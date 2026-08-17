-- Multi-source Xtream support.
--
-- Until now the app read from a single provider configured through the
-- XTREAM_* environment variables. That provider survives as the implicit
-- "default" source; this table holds every additional one.

CREATE TABLE public.xtream_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Stable slug used inside media ids (movie:<slug>:<stream_id>). Renaming it
  -- would invalidate stored favourites, so it is immutable in the admin UI.
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$' AND slug <> 'default'),
  name text NOT NULL,
  server_url text NOT NULL,
  username text NOT NULL,
  password text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 100,
  last_checked_at timestamptz,
  last_status text NOT NULL DEFAULT 'unknown' CHECK (last_status IN ('unknown','up','down')),
  last_error text,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Rows carry provider passwords. Only the service role reads them; admins
-- manage sources through server functions, never by selecting the table
-- directly from the browser.
REVOKE ALL ON public.xtream_sources FROM anon, authenticated;
GRANT ALL ON public.xtream_sources TO service_role;
ALTER TABLE public.xtream_sources ENABLE ROW LEVEL SECURITY;

-- No policy for authenticated: RLS denies by default, so a leaked anon key
-- cannot read provider credentials even if the grant were widened later.
CREATE POLICY "xtream_sources_service_only" ON public.xtream_sources
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

CREATE TRIGGER xtream_sources_touch
  BEFORE UPDATE ON public.xtream_sources
  FOR EACH ROW EXECUTE FUNCTION public.tg_touch_updated_at();

CREATE INDEX xtream_sources_pick ON public.xtream_sources (enabled, priority, slug);

-- Cloudflare Stream assets were unique on (kind, xtream_id). Two providers
-- routinely reuse the same numeric stream id, so the source has to be part of
-- the key or one provider's asset would be served for another's title.
ALTER TABLE public.cf_stream_assets
  ADD COLUMN source_id text NOT NULL DEFAULT 'default';

ALTER TABLE public.cf_stream_assets
  DROP CONSTRAINT IF EXISTS cf_stream_assets_kind_xtream_id_key;

ALTER TABLE public.cf_stream_assets
  ADD CONSTRAINT cf_stream_assets_kind_source_xtream_id_key
  UNIQUE (kind, source_id, xtream_id);
