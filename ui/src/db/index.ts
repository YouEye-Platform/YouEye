/**
 * Database Client
 *
 * Creates a single shared database connection using the `postgres` driver
 * and Drizzle ORM. The DATABASE_URL environment variable must be set.
 *
 * Includes auto-migration: tables are created on first DB access if they
 * don't exist. This makes YE-UI self-healing — it won't fail if Spine's
 * schema init didn't run or failed silently.
 */

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";
import { isNextProductionBuild } from "@/lib/runtime-phase";
import { runCoreSchemaOnce, runFreshCoreSchemaOnce } from "@/lib/core-schema";
import { waitForDatabase } from "@/lib/database-wait";

const connectionString = process.env.DATABASE_URL!;

const queryClient = postgres(connectionString, {
  // Idempotent DDL in ensureSchema() emits "relation already exists,
  // skipping" NOTICEs on every boot — drop those, surface anything else so
  // real schema problems stay visible in the journal.
  onnotice: (notice) => {
    if (/already exists, skipping/.test(notice.message ?? "")) return;
    console.log("[db notice]", notice.message);
  },
});

export const db = drizzle(queryClient, { schema });

let schemaReady = false;
let schemaInitInFlight: Promise<void> | null = null;

/**
 * Ensure all required tables exist. Safe to call multiple times and safe
 * under concurrency — the guard is single-flight, so parallel first requests
 * await the same init run instead of each running the full DDL sequence
 * (which double-ran the whole init on boot). Readiness failures can retry.
 * New-format durable receipts prevent retrying uncertain schema effects.
 */
export async function ensureSchema(freshOnly = false) {
  if (schemaReady) return;
  if (isNextProductionBuild()) return;

  if (!schemaInitInFlight) {
    schemaInitInFlight = (async () => {
      // Connectivity is a read-only preflight, before durable migration intent.
      if (freshOnly) {
        // On a first boot the database may answer a little after this process starts: wait for it, bounded.
        if (!await runFreshCoreSchemaOnce(initSchema, undefined, () => waitForDatabase(() => queryClient`SELECT 1`))) return;
      } else {
        await queryClient`SELECT 1`;
        await runCoreSchemaOnce('ui', initSchema);
      }
      schemaReady = true;
    })().finally(() => {
      schemaInitInFlight = null;
    });
  }
  await schemaInitInFlight;
  // A normal caller may have joined a fresh-only probe that skipped an unmanaged
  // or update marker. It still owes its ordinary explicit initialization.
  if (!schemaReady && !freshOnly) await ensureSchema();
}

export async function ensureFreshSchema() {
  await ensureSchema(true);
}

async function initSchema() {
  try {
    await queryClient`CREATE TABLE IF NOT EXISTS admission_projections (
      app_id text PRIMARY KEY, installation_id uuid NOT NULL,
      revision text NOT NULL, snapshot jsonb NOT NULL
    )`;
    await queryClient`CREATE TABLE IF NOT EXISTS identity_deletions (identity_id uuid PRIMARY KEY)`;
    await queryClient`
      CREATE TABLE IF NOT EXISTS users (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        identity_id TEXT UNIQUE,
        username TEXT UNIQUE,
        name TEXT,
        email TEXT UNIQUE,
        image TEXT,
        is_admin BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    // Add new user identity columns (safe on existing installs)
    await queryClient`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'users' AND column_name = 'authentik_id'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = 'users' AND column_name = 'identity_id'
        ) THEN
          ALTER TABLE users RENAME COLUMN authentik_id TO identity_id;
        END IF;
      END $$`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_id TEXT UNIQUE`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS first_name TEXT`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_name TEXT`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS bio TEXT`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone TEXT`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS user_origin TEXT`;
    await queryClient`ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_completed BOOLEAN DEFAULT FALSE`;
    // Only the update that introduces the column exempts existing people from the welcome.
    await queryClient`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'walkthrough_seen_at'
        ) THEN
          ALTER TABLE users ADD COLUMN walkthrough_seen_at TIMESTAMPTZ;
          UPDATE users SET walkthrough_seen_at = now();
        END IF;
        -- The button that opens the tour again is for new people: whoever had the welcome before it came gets none.
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'walkthrough_done_at'
        ) THEN
          ALTER TABLE users ADD COLUMN walkthrough_done_at TIMESTAMPTZ;
          UPDATE users SET walkthrough_done_at = walkthrough_seen_at;
        END IF;
      END $$`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS widgets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        app_id TEXT,
        widget_type TEXT NOT NULL,
        position_x REAL NOT NULL DEFAULT 50,
        position_y REAL NOT NULL DEFAULT 50,
        width REAL NOT NULL DEFAULT 30,
        height REAL NOT NULL DEFAULT 10,
        settings JSONB DEFAULT '{}',
        "order" INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW()
      )`;
    // The desktop home's pages (an older build ignores the column and shows every widget on one page).
    await queryClient`ALTER TABLE widgets ADD COLUMN IF NOT EXISTS page INTEGER NOT NULL DEFAULT 0`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS apps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT,
        container_url TEXT,
        subdomain TEXT,
        icon TEXT,
        enabled BOOLEAN DEFAULT TRUE,
        status TEXT DEFAULT 'unknown',
        manifest JSONB DEFAULT '{}',
        display_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    // App gateway migration — token hash for app-to-UI auth
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS token_hash TEXT`;

    // Independent of app data so unregister cannot erase revocation watermarks.
    await queryClient`
      CREATE TABLE IF NOT EXISTS app_service_credentials (
        app_id TEXT PRIMARY KEY,
        projection JSONB NOT NULL,
        verifier_hash TEXT NOT NULL UNIQUE,
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      )`;

    await queryClient`ALTER TABLE app_service_credentials ADD COLUMN IF NOT EXISTS ready BOOLEAN NOT NULL DEFAULT FALSE`;

    // SSO entry URL — apps with SSO can specify a direct login path
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS sso_entry_url TEXT`;

    // Per-app white-label branding columns
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS branding_wordart JSONB`;
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS header_display_mode TEXT DEFAULT 'logo-text'`;

    // Bridge/connection state (pushed from the Control Panel)
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS connections JSONB`;

    // The app's picture for the dark theme (sent by the Control Panel with its usual one). Apps from before this
    // column get the light tile until then: a dark logo must not vanish on the dark theme.
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS icon_dark TEXT DEFAULT 'tile'`;

    // The bundle that installed the app, and whether a fresh install still has to be placed for each person
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS bundle_id TEXT`;
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS bundle_name TEXT`;
    await queryClient`ALTER TABLE apps ADD COLUMN IF NOT EXISTS place_as_new BOOLEAN DEFAULT FALSE`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS user_settings (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        settings JSONB DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value JSONB,
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS user_app_config (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        app_id TEXT NOT NULL,
        custom_name TEXT,
        custom_icon_url TEXT,
        display_order INTEGER DEFAULT 0,
        UNIQUE(user_id, app_id)
      )`;

    // Per-app user branding override columns
    await queryClient`ALTER TABLE user_app_config ADD COLUMN IF NOT EXISTS branding_wordart JSONB`;
    await queryClient`ALTER TABLE user_app_config ADD COLUMN IF NOT EXISTS header_display_mode TEXT`;

    // All apps folder membership (which folder an app is in)
    await queryClient`ALTER TABLE user_app_config ADD COLUMN IF NOT EXISTS folder_id TEXT`;
    await queryClient`ALTER TABLE user_app_config ADD COLUMN IF NOT EXISTS launcher_visible BOOLEAN DEFAULT TRUE`;
    // Placed after an install and not opened yet (the New dot)
    await queryClient`ALTER TABLE user_app_config ADD COLUMN IF NOT EXISTS is_new BOOLEAN DEFAULT FALSE`;

    // The drawer holds only what each person pins (user_drawer_pins). Before, every app was in every drawer unless
    // taken out (`visible`), and drawer sections grouped them: both go, so after this update every drawer starts
    // empty and every app stays in All apps in its order (`display_order`, `folder_id` are kept).
    await queryClient`ALTER TABLE user_app_config DROP COLUMN IF EXISTS visible`;
    await queryClient`ALTER TABLE user_app_config DROP COLUMN IF EXISTS section_id`;
    await queryClient`DROP TABLE IF EXISTS user_drawer_sections`;

    // All apps folders
    await queryClient`
      CREATE TABLE IF NOT EXISTS user_launcher_folders (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL,
        name TEXT NOT NULL,
        display_order INTEGER DEFAULT 0,
        UNIQUE(user_id, folder_id)
      )`;
    await queryClient`ALTER TABLE user_launcher_folders ADD COLUMN IF NOT EXISTS bundle_id TEXT`;

    // Each person's drawer: the apps and folders they pinned, in their order
    await queryClient`
      CREATE TABLE IF NOT EXISTS user_drawer_pins (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('app', 'folder')),
        item_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        UNIQUE(user_id, kind, item_id)
      )`;

    // App opens per person (the empty drawer's suggestions)
    await queryClient`
      CREATE TABLE IF NOT EXISTS user_app_opens (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        app_id TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_opened_at TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE(user_id, app_id)
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS notifications (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL DEFAULT 'info',
        title TEXT NOT NULL,
        message TEXT,
        app_id TEXT,
        action JSONB,
        read BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE INDEX IF NOT EXISTS idx_notif_user_unread
        ON notifications(user_id, read) WHERE read = false`;
    // Who sent each notification: only an app's own shows in its style. Older builds ignore both.
    await queryClient`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS sender TEXT`;
    await queryClient`ALTER TABLE notifications ADD COLUMN IF NOT EXISTS surface_id TEXT`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS user_assets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        asset_type TEXT NOT NULL,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        storage_path TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS timeline_entries (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        collection TEXT NOT NULL,
        encrypted_blob TEXT NOT NULL,
        nonce TEXT NOT NULL,
        encryption_type TEXT DEFAULT 'pin',
        wrapped_key TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    // Hybrid encryption columns for timeline entries (safe on existing installs)
    await queryClient`ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS encryption_type TEXT DEFAULT 'pin'`;
    await queryClient`ALTER TABLE timeline_entries ADD COLUMN IF NOT EXISTS wrapped_key TEXT`;

    await queryClient`
      CREATE INDEX IF NOT EXISTS idx_timeline_user_collection
        ON timeline_entries(user_id, collection)`;

    // What a timeline read filters and sorts by, encrypted as the entries are (lib/db/queries/timeline-index.ts).
    await queryClient`
      CREATE TABLE IF NOT EXISTS timeline_index (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        encrypted_index TEXT NOT NULL,
        nonce TEXT NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS user_encryption_keys (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        salt TEXT NOT NULL,
        key_hash TEXT NOT NULL,
        iterations INTEGER NOT NULL DEFAULT 600000,
        public_key TEXT,
        encrypted_private_key TEXT,
        private_key_nonce TEXT,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    // Hybrid encryption keypair columns (safe on existing installs)
    await queryClient`ALTER TABLE user_encryption_keys ADD COLUMN IF NOT EXISTS public_key TEXT`;
    await queryClient`ALTER TABLE user_encryption_keys ADD COLUMN IF NOT EXISTS encrypted_private_key TEXT`;
    await queryClient`ALTER TABLE user_encryption_keys ADD COLUMN IF NOT EXISTS private_key_nonce TEXT`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS pin_sessions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        encrypted_derived_key TEXT NOT NULL,
        session_nonce TEXT NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS app_permissions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        app_id TEXT NOT NULL,
        permission TEXT NOT NULL,
        granted BOOLEAN DEFAULT FALSE,
        granted_at TIMESTAMP DEFAULT NOW(),
        grant_type TEXT DEFAULT 'persistent',
        UNIQUE(user_id, app_id, permission)
      )`;

    await queryClient`
      CREATE INDEX IF NOT EXISTS idx_perm_user_app
        ON app_permissions(user_id, app_id)`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS permission_audit (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID,
        app_id TEXT NOT NULL,
        permission TEXT NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS webhook_subscriptions (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        subscriber_app_id TEXT NOT NULL,
        event TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS inter_app_log (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID,
        from_app_id TEXT NOT NULL,
        to_app_id TEXT NOT NULL,
        request_type TEXT NOT NULL,
        success BOOLEAN DEFAULT FALSE,
        error_message TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS themes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        colors JSONB NOT NULL,
        is_preset BOOLEAN DEFAULT FALSE,
        created_by UUID REFERENCES users(id) ON DELETE SET NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS user_theme_preferences (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        theme_id UUID NOT NULL REFERENCES themes(id) ON DELETE CASCADE,
        app_overrides JSONB DEFAULT '{}',
        updated_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE TABLE IF NOT EXISTS wordart_presets (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        style JSONB NOT NULL,
        scope TEXT NOT NULL DEFAULT 'user',
        created_at TIMESTAMP DEFAULT NOW()
      )`;

    await queryClient`
      CREATE INDEX IF NOT EXISTS idx_wordart_presets_user
        ON wordart_presets(user_id)`;

    // Per-app wordart presets
    await queryClient`ALTER TABLE wordart_presets ADD COLUMN IF NOT EXISTS app_id TEXT`;

    // Apps' notifications into YouEye. Older builds ignore the tables.
    await queryClient`
      CREATE TABLE IF NOT EXISTS app_notify (
        app_id TEXT PRIMARY KEY,
        token_hash TEXT,
        enabled BOOLEAN NOT NULL,
        audience TEXT NOT NULL,
        items BOOLEAN NOT NULL,
        revision BIGINT NOT NULL,
        digest TEXT NOT NULL
      )`;
    await queryClient`
      CREATE TABLE IF NOT EXISTS app_notify_person (
        app_id TEXT NOT NULL,
        person_id UUID NOT NULL,
        token_hash TEXT,
        account TEXT,
        PRIMARY KEY (app_id, person_id)
      )`;
    await queryClient`
      CREATE TABLE IF NOT EXISTS app_notify_waiting (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        app_id TEXT NOT NULL,
        item TEXT NOT NULL,
        item_group TEXT,
        title TEXT NOT NULL,
        message TEXT,
        link TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )`;
    await queryClient`CREATE INDEX IF NOT EXISTS idx_app_notify_token ON app_notify(token_hash)`;
    await queryClient`CREATE INDEX IF NOT EXISTS idx_app_notify_person_token ON app_notify_person(token_hash)`;
    await queryClient`CREATE INDEX IF NOT EXISTS idx_app_notify_waiting_app ON app_notify_waiting(app_id, created_at)`;

    // Seed preset themes if the themes table is empty
    await seedPresetThemes();

    console.log("[schema] The dashboard's database tables are up to date");
  } catch (e) {
    console.error("Schema initialization failed:", e);
    throw e;
  }
}

/**
 * Seed the built-in preset themes: every preset not stored yet, by name (so a
 * box set up before the YouEye preset existed gains it; stored presets and
 * people's own themes are left as they are).
 */
async function seedPresetThemes() {
  const rows = await queryClient`SELECT name FROM themes WHERE is_preset = true`;
  const { presetsMissing } = await import("@/lib/themes/presets");
  const missing = presetsMissing(rows.map((row) => String(row.name)));
  for (const preset of missing) {
    await queryClient`
      INSERT INTO themes (name, colors, is_preset)
      VALUES (${preset.name}, ${JSON.stringify(preset.colors)}::jsonb, true)
    `;
  }
  if (missing.length) console.log(`[themes] Seeded ${missing.length} preset themes`);
}
