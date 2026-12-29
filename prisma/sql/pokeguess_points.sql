ALTER TABLE public."user"
	ADD COLUMN IF NOT EXISTS guess_points_balance bigint NOT NULL DEFAULT 0,
	ADD COLUMN IF NOT EXISTS guess_points_total bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.guess_points_award (
	event_id uuid PRIMARY KEY,
	user_id bigint NOT NULL,
	points bigint NOT NULL CHECK (points > 0),
	payload_hash char(64) NOT NULL,
	balance_after bigint NOT NULL CHECK (balance_after >= 0),
	total_after bigint NOT NULL CHECK (total_after >= 0),
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guess_points_award_user_created_idx
	ON public.guess_points_award(user_id, created_at DESC);

DO $$
BEGIN
	CREATE TYPE public."GuessPointsPurchaseStatus" AS ENUM ('DEBITED', 'REFUNDED', 'INSUFFICIENT');
EXCEPTION
	WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS public.guess_points_purchase (
	purchase_id uuid PRIMARY KEY,
	user_id bigint NOT NULL,
	amount bigint NOT NULL CHECK (amount > 0),
	status public."GuessPointsPurchaseStatus" NOT NULL CHECK (status IN ('DEBITED', 'REFUNDED', 'INSUFFICIENT')),
	balance_after bigint NOT NULL CHECK (balance_after >= 0),
	total_after bigint NOT NULL CHECK (total_after >= 0),
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS guess_points_purchase_user_created_idx
	ON public.guess_points_purchase(user_id, created_at DESC);

-- Upgrade a table created by the earlier varchar-based script.
ALTER TABLE public.guess_points_purchase
	DROP CONSTRAINT IF EXISTS guess_points_purchase_status_check;
ALTER TABLE public.guess_points_purchase
	ALTER COLUMN status TYPE public."GuessPointsPurchaseStatus"
	USING status::text::public."GuessPointsPurchaseStatus";
ALTER TABLE public.guess_points_purchase
	ADD CONSTRAINT guess_points_purchase_status_check
	CHECK (status IN ('DEBITED', 'REFUNDED', 'INSUFFICIENT'));

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.guess_points_award'::regclass AND conname = 'guess_points_award_user_id_fkey') THEN
		ALTER TABLE public.guess_points_award ADD CONSTRAINT guess_points_award_user_id_fkey
			FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE ON UPDATE CASCADE;
	END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.guess_points_purchase'::regclass AND conname = 'guess_points_purchase_user_id_fkey') THEN
		ALTER TABLE public.guess_points_purchase ADD CONSTRAINT guess_points_purchase_user_id_fkey
			FOREIGN KEY (user_id) REFERENCES public."user"(id) ON DELETE CASCADE ON UPDATE CASCADE;
	END IF;
END $$;
