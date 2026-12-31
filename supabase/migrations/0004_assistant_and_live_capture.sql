-- ==============================================================================
-- MIGRATION: 0004_assistant_and_live_capture.sql
-- Tabelas opcionais/aditivas para configurações do assistente e índice de sync do Drive
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. public.bot_settings
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.bot_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS set_bot_settings_updated_at ON public.bot_settings;
CREATE TRIGGER set_bot_settings_updated_at
    BEFORE UPDATE ON public.bot_settings
    FOR EACH ROW EXECUTE FUNCTION public.trigger_set_updated_at();

-- ------------------------------------------------------------------------------
-- 2. public.drive_sync_index
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.drive_sync_index (
    drive_file_id TEXT PRIMARY KEY,
    file_name TEXT NOT NULL,
    cycle_id UUID REFERENCES public.bill_cycles(id) ON DELETE SET NULL,
    document_kind TEXT NOT NULL DEFAULT 'UNKNOWN',
    status TEXT NOT NULL DEFAULT 'SEEN',
    processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_drive_sync_index_cycle_id
    ON public.drive_sync_index(cycle_id);

CREATE INDEX IF NOT EXISTS idx_drive_sync_index_status_processed
    ON public.drive_sync_index(status, processed_at DESC);

-- ------------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY (RLS)
-- ------------------------------------------------------------------------------
ALTER TABLE public.bot_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drive_sync_index ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users can manage bot_settings" ON public.bot_settings;
CREATE POLICY "Authenticated users can manage bot_settings"
    ON public.bot_settings FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS "Authenticated users can manage drive_sync_index" ON public.drive_sync_index;
CREATE POLICY "Authenticated users can manage drive_sync_index"
    ON public.drive_sync_index FOR ALL
    TO authenticated
    USING (true)
    WITH CHECK (true);
