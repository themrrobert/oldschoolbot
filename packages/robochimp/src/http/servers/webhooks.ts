import { createHash, createHmac, createPublicKey, timingSafeEqual, verify as verifySignature } from 'node:crypto';
import { Hono } from 'hono';

import { globalConfig } from '@/constants.js';
import { type HonoServerGeneric, httpErr } from '@/http/serverUtil.js';
import { type GithubSponsorsWebhookData, verifyGithubSecret } from '@/lib/githubSponsor.js';
import {
	getVerifiedPatreonCampaign,
	handlePatreonWebhook,
	isPatreonEvent,
	logIgnoredPatreonWebhook,
	parseStrToTier,
	patreonTask
} from '@/lib/patreon.js';
import { RUser } from '@/structures/RUser.js';
import { cyrTiers } from '@/util.js';

export const webhooksServer = new Hono<HonoServerGeneric>();

const cyrPaymentSignatureHeader = 'x-cyr-payment-signature';
const discordIDRegex = /^\d{17,20}$/;
const sha256HexRegex = /^[a-f\d]{64}$/i;
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decimalIDRegex = /^[1-9]\d{0,19}$/;
const guessAwardPublicKey =
	'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN57sMYTp7YS8FVJCZ0PuoGdRguv/mzqvzP4yf2AYX8z award-key@guess.cyr.lol';
const guessAwardKeyPrefix = Buffer.from('302a300506032b6570032100', 'hex');
type CyrPaymentPerk = { number: number; isCyr: boolean; isGift?: true };

function parseOpenSshEd25519PublicKey(publicKey: string) {
	const parts = publicKey.trim().split(/\s+/);
	if (parts.length < 2 || parts[0] !== 'ssh-ed25519') throw new Error('Invalid public key');
	const blob = Buffer.from(parts[1]!, 'base64');
	let offset = 0;
	const readString = () => {
		if (offset + 4 > blob.length) throw new Error('Invalid public key');
		const length = blob.readUInt32BE(offset);
		offset += 4;
		if (offset + length > blob.length) throw new Error('Invalid public key');
		const value = blob.subarray(offset, offset + length);
		offset += length;
		return value;
	};
	if (readString().toString() !== 'ssh-ed25519') throw new Error('Invalid public key');
	const rawKey = readString();
	if (rawKey.length !== 32 || offset !== blob.length) throw new Error('Invalid public key');
	return createPublicKey({ key: Buffer.concat([guessAwardKeyPrefix, rawKey]), format: 'der', type: 'spki' });
}

function verifyGuessAwardSignature(raw: string, timestamp: string | undefined, signature: string | undefined) {
	if (!timestamp || !/^\d{10}$/.test(timestamp) || !signature) return false;
	const sentAt = Number(timestamp);
	if (Math.abs(Math.floor(Date.now() / 1000) - sentAt) > 300) return false;
	let decodedSignature: Buffer;
	try {
		decodedSignature = Buffer.from(signature, 'base64');
	} catch {
		return false;
	}
	if (decodedSignature.length !== 64 || decodedSignature.toString('base64') !== signature) return false;
	const message = `POKEGUESS-AWARD-V1\n${timestamp}\n${raw}`;
	try {
		return verifySignature(
			null,
			Buffer.from(message),
			parseOpenSshEd25519PublicKey(guessAwardPublicKey),
			decodedSignature
		);
	} catch {
		return false;
	}
}

type GuessPointsRow = { guess_points_balance: bigint; guess_points_total: bigint };
type GuessAwardBody = {
	event_id: string;
	puzzle_id: string;
	winner_id: string;
	discord_id: string;
	pokemon_id: number;
	points: number;
	testing: boolean;
};

async function applyGuessAward(raw: string, body: GuessAwardBody) {
	const userID = BigInt(body.discord_id);
	const points = BigInt(body.points);
	const payloadHash = createHash('sha256').update(raw).digest('hex');
	return roboChimpClient.$transaction(async tx => {
		await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${body.event_id}, 0))::text`;
		const existing = await tx.$queryRaw<
			Array<{ user_id: bigint; points: bigint; payload_hash: string; balance_after: bigint; total_after: bigint }>
		>`SELECT user_id, points, payload_hash, balance_after, total_after FROM guess_points_award WHERE event_id = ${body.event_id}::uuid`;
		if (existing.length > 0) {
			const receipt = existing[0]!;
			if (receipt.user_id !== userID || receipt.points !== points || receipt.payload_hash !== payloadHash) {
				return { conflict: true as const };
			}
			return {
				conflict: false as const,
				duplicate: true,
				balance: receipt.balance_after,
				total: receipt.total_after
			};
		}

		const updated = await tx.$queryRaw<GuessPointsRow[]>`
			INSERT INTO public."user" AS robo_user (
				id, bits, leagues_completed_tasks_ids, store_bitfield, guess_points_balance, guess_points_total
			)
			VALUES (${userID}, ARRAY[]::integer[], ARRAY[]::integer[], ARRAY[]::integer[], ${points}, ${points})
			ON CONFLICT (id) DO UPDATE
			SET guess_points_balance = robo_user.guess_points_balance + ${points},
				guess_points_total = robo_user.guess_points_total + ${points}
			RETURNING guess_points_balance, guess_points_total
		`;
		if (updated.length === 0) return { missingUser: true as const };
		const receipt = updated[0]!;
		await tx.$executeRaw`
			INSERT INTO guess_points_award (event_id, user_id, points, payload_hash, balance_after, total_after)
			VALUES (${body.event_id}::uuid, ${userID}, ${points}, ${payloadHash}, ${receipt.guess_points_balance}, ${receipt.guess_points_total})
		`;
		return {
			conflict: false as const,
			duplicate: false,
			balance: receipt.guess_points_balance,
			total: receipt.guess_points_total
		};
	});
}

webhooksServer.post('/pokeguess', async c => {
	if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
		return httpErr.BAD_REQUEST({ message: 'Expected application/json' });
	}
	const raw = await c.req.text();
	if (raw.length === 0 || Buffer.byteLength(raw, 'utf8') > 8192) {
		return httpErr.BAD_REQUEST({ message: 'Invalid body size' });
	}
	if (!verifyGuessAwardSignature(raw, c.req.header('x-pokeguess-timestamp'), c.req.header('x-pokeguess-signature'))) {
		return httpErr.UNAUTHORIZED({ message: 'Invalid or expired signature' });
	}

	let body: GuessAwardBody;
	try {
		body = JSON.parse(raw) as GuessAwardBody;
	} catch {
		return httpErr.BAD_REQUEST({ message: 'Invalid JSON body' });
	}
	const expectedKeys = ['discord_id', 'event_id', 'points', 'pokemon_id', 'puzzle_id', 'testing', 'winner_id'];
	if (
		!body ||
		typeof body !== 'object' ||
		Object.keys(body).sort().join(',') !== expectedKeys.join(',') ||
		!uuidRegex.test(body.event_id) ||
		!decimalIDRegex.test(body.puzzle_id) ||
		!decimalIDRegex.test(body.winner_id) ||
		!discordIDRegex.test(body.discord_id) ||
		!Number.isSafeInteger(body.pokemon_id) ||
		body.pokemon_id < 1 ||
		!Number.isSafeInteger(body.points) ||
		body.points < 1 ||
		body.points > 1_000_000 ||
		typeof body.testing !== 'boolean'
	) {
		return httpErr.BAD_REQUEST({ message: 'Invalid Pokeguess award fields' });
	}

	if (body.testing) {
		const rows = await roboChimpClient.$queryRaw<GuessPointsRow[]>`
			SELECT guess_points_balance, guess_points_total FROM public."user" WHERE id = ${BigInt(body.discord_id)}
		`;
		if (rows.length === 0) return httpErr.NOT_FOUND({ message: 'Robochimp user not found' });
		return c.json({
			success: true,
			dry_run: true,
			event_id: body.event_id,
			new_points: body.points,
			guess_points_balance: (rows[0]!.guess_points_balance + BigInt(body.points)).toString(),
			guess_points_total: (rows[0]!.guess_points_total + BigInt(body.points)).toString()
		});
	}

	try {
		const result = await applyGuessAward(raw, body);
		if ('missingUser' in result) return httpErr.NOT_FOUND({ message: 'Robochimp user not found' });
		if (result.conflict) return c.json({ success: false, error: 'EVENT_ID_CONFLICT' }, 409);
		return c.json({
			success: true,
			applied: !result.duplicate,
			duplicate: result.duplicate,
			event_id: body.event_id,
			new_points: body.points,
			guess_points_balance: result.balance.toString(),
			guess_points_total: result.total.toString()
		});
	} catch (error) {
		console.error('Pokeguess award failed', error);
		return c.json({ success: false, error: 'AWARD_FAILED' }, 500);
	}
});

function verifyCyrPaymentSignature(raw: string, signature: string | undefined) {
	const secret = globalConfig.cyrPaymentWebhookSecret;
	if (!secret || !signature?.startsWith('sha256=')) return false;

	const expected = createHmac('sha256', secret).update(raw).digest('hex');
	const received = signature.slice('sha256='.length);
	if (!sha256HexRegex.test(received)) return false;
	return timingSafeEqual(Buffer.from(received, 'hex'), Buffer.from(expected, 'hex'));
}

webhooksServer.post('/get-user-entitlements', async c => {
	const raw = await c.req.text();
	if (!verifyCyrPaymentSignature(raw, c.req.header(cyrPaymentSignatureHeader))) {
		return httpErr.UNAUTHORIZED({ message: 'Invalid signature' });
	}

	let discordID: unknown;
	try {
		discordID = (JSON.parse(raw) as { discordID?: unknown }).discordID;
	} catch {
		return httpErr.BAD_REQUEST({ message: 'Invalid body' });
	}
	if (typeof discordID !== 'string' || !discordIDRegex.test(discordID)) {
		return httpErr.BAD_REQUEST({ message: 'Invalid Discord ID' });
	}

	const user = await roboChimpClient.user.findUnique({
		where: { id: BigInt(discordID) },
		select: {
			bits: true,
			premium_balance_tier: true,
			premium_balance_is_cyr: true,
			premium_balance_expiry_date: true
		}
	});
	if (!user) return httpErr.NOT_FOUND({ message: 'Robochimp user not found' });

	const cyrPatreonTier = cyrTiers.find(tier => user.bits.includes(tier.bit));
	const perks: CyrPaymentPerk[] = cyrPatreonTier ? [{ number: cyrPatreonTier.number, isCyr: true }] : [];
	const isActivePremium =
		user.premium_balance_tier !== null &&
		user.premium_balance_expiry_date !== null &&
		Number(user.premium_balance_expiry_date) > Date.now();
	if (isActivePremium) {
		perks.push({
			number: user.premium_balance_tier! - 1,
			isCyr: Boolean(user.premium_balance_is_cyr),
			isGift: true
		});
	}

	const hasCyrTier6Or7 = perks.some(perk => perk.isCyr && perk.number >= 6);
	if (!hasCyrTier6Or7) {
		return httpErr.FORBIDDEN({ message: 'Cyr Patreon Tier 6 or 7 is required' });
	}

	return c.json(perks);
});

webhooksServer.post('/patreon', async c => {
	const signature = c.req.header('x-patreon-signature');
	if (!signature) return httpErr.BAD_REQUEST({ message: 'Missing header' });

	const raw = await c.req.text();
	if (!raw) {
		return httpErr.BAD_REQUEST({ message: 'Missing body' });
	}

	console.log('Patreon webhook coming in...');
	const campaign = getVerifiedPatreonCampaign(raw, signature);
	if (!campaign) return httpErr.BAD_REQUEST({ message: 'Unverified' });

	const patreonEvent = c.req.header('X-Patreon-Event');
	if (!isPatreonEvent(patreonEvent)) {
		console.log(`Ignoring Patreon webhook event ${patreonEvent ?? 'unknown'}.`);
		await logIgnoredPatreonWebhook(raw, patreonEvent ?? null, campaign);
		return c.text('OK');
	}

	console.log(`Verified Patreon ${patreonEvent} webhook for ${campaign.source}.`);
	try {
		const result = await handlePatreonWebhook(raw, patreonEvent, campaign);
		if (result) {
			console.log(result.slice(0, 1950));
		}
	} catch (err) {
		console.error(err);
		return httpErr.BAD_REQUEST({ message: 'Invalid Patreon webhook body' });
	}

	return c.text('OK');
});

webhooksServer.post('/github', async c => {
	const sig = c.req.header('x-hub-signature');
	const raw = await c.req.text();

	let parsed: GithubSponsorsWebhookData | null = null;
	try {
		parsed = JSON.parse(raw) as GithubSponsorsWebhookData;
	} catch {
		return httpErr.BAD_REQUEST();
	}

	const isVerified = verifyGithubSecret(JSON.stringify(parsed), sig);
	if (!isVerified) return httpErr.BAD_REQUEST();

	const data = parsed;
	const user = await roboChimpClient.user.findFirst({
		where: { github_id: Number(data.sender.id) }
	});

	switch (data.action) {
		case 'created': {
			const tier = parseStrToTier(data.sponsorship.tier.name);
			if (!tier) break;
			if (user) await patreonTask.changeTier(new RUser(user), tier);
			break;
		}
		case 'tier_changed':
		case 'pending_tier_change': {
			const to = parseStrToTier(data.sponsorship.tier.name);
			if (!to) break;
			if (user) await patreonTask.changeTier(new RUser(user), to);
			break;
		}
		case 'cancelled': {
			const tier = parseStrToTier(data.sponsorship.tier.name);
			if (!tier) break;
			if (user) await patreonTask.removePerks(new RUser(user), 'Cancelled');
			break;
		}
		default:
			break;
	}

	return c.text('OK');
});
