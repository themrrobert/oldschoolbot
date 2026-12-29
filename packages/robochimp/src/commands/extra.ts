export const extraCommand = defineCommand({
	name: 'extra',
	description: 'Extra account tools.',
	options: [
		{
			type: 'SubcommandGroup',
			name: 'poke_guess',
			description: 'Pokeguess rewards.',
			options: [
				{
					type: 'Subcommand',
					name: 'stats',
					description: 'View your Pokeguess point balance and lifetime winnings.'
				}
			]
		}
	],
	run: async ({ options, user }) => {
		if (!options.poke_guess?.stats) return 'Unknown Pokeguess command.';
		const rows = await roboChimpClient.$queryRaw<
			Array<{ guess_points_balance: bigint; guess_points_total: bigint }>
		>`SELECT guess_points_balance, guess_points_total FROM public."user" WHERE id = ${user.id}`;
		if (rows.length === 0) return 'Your RoboChimp account could not be found.';
		const { guess_points_balance, guess_points_total } = rows[0]!;
		return `**Pokeguess points**\nSpendable balance: **${guess_points_balance.toLocaleString()}**\nLifetime earned: **${guess_points_total.toLocaleString()}**`;
	}
});
