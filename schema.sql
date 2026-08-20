-- College Lost & Found System Schema
--
-- Phase 1 security model:
-- * Anonymous users may read active listings and submit reports.
-- * UPDATE/DELETE are intentionally NOT granted to anonymous users.
-- * The Express backend uses the Supabase service-role key for admin-only
--   mutations and Storage uploads. Never expose that key to the browser.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS public.items (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('lost', 'found')),
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    location TEXT NOT NULL,
    item_date DATE NOT NULL,
    contact_name TEXT,
    contact_email TEXT NOT NULL,
    image_url TEXT,
    status TEXT DEFAULT 'active' CHECK (status IN ('active', 'resolved'))
);

ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;

-- Re-runnable policy setup.
DROP POLICY IF EXISTS "Allow public read access" ON public.items;
DROP POLICY IF EXISTS "Allow public insert access" ON public.items;
DROP POLICY IF EXISTS "Allow anonymous update access" ON public.items;
DROP POLICY IF EXISTS "Allow anonymous delete access" ON public.items;

-- Public users only need to browse and submit reports.
CREATE POLICY "Allow public read access"
ON public.items
FOR SELECT
TO anon, authenticated
USING (true);

CREATE POLICY "Allow public insert access"
ON public.items
FOR INSERT
TO anon, authenticated
WITH CHECK (true);

-- No public UPDATE or DELETE policies are created.
-- Admin mutations are performed server-side using SUPABASE_SERVICE_ROLE_KEY.

-- Storage hardening
-- Create the bucket as private or public-read according to deployment needs.
-- The backend generates the public URL after upload, so the bucket may remain
-- public-read for the current frontend. Client-side INSERT/UPDATE/DELETE access
-- must not be granted.
--
-- If the bucket already exists, apply these policies in Supabase SQL Editor:
--
-- DROP POLICY IF EXISTS "Public upload item images" ON storage.objects;
-- DROP POLICY IF EXISTS "Public update item images" ON storage.objects;
-- DROP POLICY IF EXISTS "Public delete item images" ON storage.objects;
-- CREATE POLICY "Public read item images" ON storage.objects
--   FOR SELECT TO anon, authenticated
--   USING (bucket_id = 'items-images');
--
-- No INSERT/UPDATE/DELETE policy is intentionally created for anon/authenticated.
-- The backend service-role client performs Storage writes.
