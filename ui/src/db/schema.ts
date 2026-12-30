/**
 * Database Schema
 *
 * Defines all PostgreSQL tables for YouEye-UI using Drizzle ORM.
 * Tables are organized into sections:
 * - Users: Authentication and user profiles
 * - Widgets: Homepage widget layout per user
 * - Apps: Registry of installed sub-applications (Phase 2)
 * - Settings: User and system preferences
 */

import {
  bigint,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  integer,
  real,
  boolean,
  jsonb,
  customType,
} from "drizzle-orm/pg-core";
import type { AppCredentialProjection } from "../../../shared/app-service-credential";

// ============================================
// Users
// ============================================

/**
 * Users table — stores authenticated users.
 * Users are created on first SSO login from the configured identity provider.
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Identity provider subject ID (unique per user in the provider) */
  identityId: text("identity_id").unique(),
  /** Username from the identity provider */
  username: text("username").unique(),
  /** Display name */
  name: text("name"),
  /** First name (synced from the identity provider given_name claim) */
  firstName: text("first_name"),
  /** Last name (synced from the identity provider family_name claim) */
  lastName: text("last_name"),
  /** User bio (free text) */
  bio: text("bio"),
  /** User timezone (IANA format, e.g. "America/New_York") */
  timezone: text("timezone"),
  /** Federation origin placeholder — always null for now */
  userOrigin: text("user_origin"),
  /** Email address */
  email: text("email").unique(),
  /** Profile image URL */
  image: text("image"),
  /** Whether user has admin privileges */
  isAdmin: boolean("is_admin").default(false),
  /** The welcome opened by itself once */
  walkthroughSeenAt: timestamp("walkthrough_seen_at", { withTimezone: true }),
  /** The tour was finished or its button on the home put away */
  walkthroughDoneAt: timestamp("walkthrough_done_at", { withTimezone: true }),
  /** Whether user has completed the first-login onboarding flow */
  onboardingCompleted: boolean("onboarding_completed").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

/** Durable receipt only: validity is process-local and expires within 60s. */
export const admissionProjections = pgTable("admission_projections", {
  appId: text("app_id").primaryKey(),
  installationId: uuid("installation_id").notNull(),
  revision: text("revision").notNull(),
  snapshot: jsonb("snapshot").notNull(),
});
export const identityDeletions = pgTable('identity_deletions', {
  identityId: uuid('identity_id').primaryKey(),
});

// ============================================
// Widgets
// ============================================

/**
 * Widgets table — stores each user's homepage widget layout.
 * Positions use percentage values (0-100) for responsive design.
 */
export const widgets = pgTable("widgets", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Owner of this widget instance */
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** App that provides this widget (null for built-in widgets) */
  appId: text("app_id"),
  /** Widget type identifier (e.g., "search", "clock", "greeting") */
  widgetType: text("widget_type").notNull(),
  /** X position as percentage (0-100, center point) */
  positionX: real("position_x").notNull().default(50),
  /** Y position as percentage (0-100, center point) */
  positionY: real("position_y").notNull().default(50),
  /** Width as percentage (0-100) */
  width: real("width").notNull().default(30),
  /** Height as percentage (0-100) */
  height: real("height").notNull().default(10),
  /** Widget-specific settings (JSON) */
  settings: jsonb("settings").$type<Record<string, unknown>>().default({}),
  /** Display order for overlapping widgets */
  order: integer("order").default(0),
  /** The desktop home's page the widget is on (0 is the first; every widget saved before pages is there) */
  page: integer("page").notNull().default(0),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Apps (Phase 2 — prepared but not used yet)
// ============================================

/**
 * Apps table — registry of installed sub-applications.
 * Each app runs in its own container and gets a subdomain.
 */
export const apps = pgTable("apps", {
  /** Unique app identifier (e.g., "notes", "cinema") */
  id: text("id").primaryKey(),
  /** Display name */
  name: text("name").notNull(),
  /** App version */
  version: text("version"),
  /** Internal container URL */
  containerUrl: text("container_url"),
  /** Subdomain for this app (e.g., "notes" → notes.example.com) */
  subdomain: text("subdomain"),
  /** A Lucide icon name, or the app's picture (a data URL) */
  icon: text("icon"),
  /** The picture for the dark theme, `tile` (the usual one on a light tile), or null (the usual one) */
  iconDark: text("icon_dark").default("tile"),
  /** Whether app is enabled */
  enabled: boolean("enabled").default(true),
  /** Health status: healthy, unhealthy, unknown */
  status: text("status").default("unknown"),
  /** App manifest data (widgets, permissions, etc.) */
  manifest: jsonb("manifest").$type<Record<string, unknown>>().default({}),
  /** Display order in app drawer */
  displayOrder: integer("display_order").default(0),
  /** SHA-256 hash of the app's gateway token (for app-to-UI API auth) */
  tokenHash: text("token_hash"),
  /** SSO entry URL path — appended to subdomain URL for auto-SSO login */
  ssoEntryUrl: text("sso_entry_url"),
  /** Admin-set default WordArt branding for this app's header */
  brandingWordart: jsonb("branding_wordart").$type<Record<string, unknown>>(),
  /** Admin-set default header display mode: logo-text, text-only, logo-only */
  headerDisplayMode: text("header_display_mode").default("logo-text"),
  /** Bridge/connection state pushed from the Control Panel — used by /api/v1/my-connections */
  connections: jsonb("connections").$type<Record<string, unknown>>(),
  /** The Market bundle that installed this app (its apps arrive together in a folder named after it) */
  bundleId: text("bundle_id"),
  bundleName: text("bundle_name"),
  /**
   * A fresh install: each person admitted to the app, who existed when it was installed, finds it at the start
   * of All apps with a New dot (placed when that person's apps are next read). Apps from before stay where they are.
   */
  placeAsNew: boolean("place_as_new").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

/**
 * Monotonic credential authority projected by CP. Deliberately has no foreign
 * key to apps: uninstall must retain its revocation/revision tombstone.
 */
export const appServiceCredentials = pgTable("app_service_credentials", {
  appId: text("app_id").primaryKey(),
  projection: jsonb("projection").$type<AppCredentialProjection>().notNull(),
  verifierHash: text("verifier_hash").notNull().unique(),
  ready: boolean("ready").notNull().default(false),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
});

// ============================================
// User App Configuration
// ============================================

/**
 * Per-user app customization: name, icon, and the app's place in All apps (its order and folder).
 * Whether an app is in the person's drawer is the pin list (`user_drawer_pins`), not this row.
 */
export const userAppConfig = pgTable("user_app_config", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** App ID from the apps table */
  appId: text("app_id").notNull(),
  /** User's custom display name for this app */
  customName: text("custom_name"),
  /** URL to user-uploaded custom icon */
  customIconUrl: text("custom_icon_url"),
  /** Kept for API clients that read it; All apps always shows every app */
  launcherVisible: boolean("launcher_visible").default(true),
  /** The app's place in All apps (loose, or inside its folder) */
  displayOrder: integer("display_order").default(0),
  /** All apps folder this app is in (references user_launcher_folders). */
  folderId: text("folder_id"),
  /** Placed after an install and not opened by this person yet: All apps shows a New dot */
  isNew: boolean("is_new").default(false),
  /** User's per-app WordArt branding override */
  brandingWordart: jsonb("branding_wordart").$type<Record<string, unknown>>(),
  /** User's per-app header display mode override */
  headerDisplayMode: text("header_display_mode"),
});

/** A person's All apps folders. */
export const userLauncherFolders = pgTable("user_launcher_folders", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Unique folder identifier per user */
  folderId: text("folder_id").notNull(),
  /** Display name */
  name: text("name").notNull(),
  /** Display order in All apps */
  displayOrder: integer("display_order").default(0),
  /** The Market bundle this folder was made for (its later apps join it) */
  bundleId: text("bundle_id"),
});

/**
 * The person's app drawer: the apps and All apps folders they pinned, in their order. Nothing else writes a pin:
 * registering or updating an app never does. Rows go with the person (cascade), the app (unregister) or the folder.
 */
export const userDrawerPins = pgTable("user_drawer_pins", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** "app" or "folder" */
  kind: text("kind").notNull(),
  /** The app id, or the person's folder id */
  itemId: text("item_id").notNull(),
  position: integer("position").notNull().default(0),
});

/** How often each person opened each app (the empty drawer suggests the household's most opened). */
export const userAppOpens = pgTable("user_app_opens", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  appId: text("app_id").notNull(),
  count: integer("count").notNull().default(0),
  lastOpenedAt: timestamp("last_opened_at", { mode: "date" }).notNull().defaultNow(),
});

// ============================================
// Notifications
// ============================================

/**
 * User notifications — transient alerts requiring attention.
 * Sources: system, native apps, admin announcements.
 */
export const notifications = pgTable("notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Type: info, success, warning, error */
  type: text("type").notNull().default("info"),
  /** Notification title */
  title: text("title").notNull(),
  /** Optional detailed message */
  message: text("message"),
  /** Source app ID (null for system notifications) */
  appId: text("app_id"),
  /** Optional action (e.g., { type: "navigate", url: "/settings" }) */
  action: jsonb("action").$type<Record<string, unknown>>(),
  /**
   * Who sent it: `app` (the app itself) or `youeye` (YouEye's notices, about an app or the box). Null on rows made
   * before it was recorded: they show as the standard row.
   */
  sender: text("sender"),
  /**
   * An app's own notification: which of its notification surfaces shows it. Null: its first (default); "": the
   * standard row (the app sent `surface_id: null`).
   */
  surfaceId: text("surface_id"),
  /** Whether user has read it */
  read: boolean("read").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// User Assets
// ============================================

/**
 * User-uploaded files — custom icons, avatars, etc.
 * Files stored on disk, metadata tracked here.
 */
export const userAssets = pgTable("user_assets", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Asset type: app-icon, avatar, logo, favicon */
  assetType: text("asset_type").notNull(),
  /** Original filename */
  filename: text("filename").notNull(),
  /** MIME type */
  mimeType: text("mime_type").notNull(),
  /** File size in bytes */
  sizeBytes: integer("size_bytes").notNull(),
  /** Path to stored file on disk */
  storagePath: text("storage_path").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Timeline (Encrypted)
// ============================================

/**
 * Timeline entries — encrypted blob storage.
 * All meaningful content is encrypted in the blob. Only collection
 * and user_id remain unencrypted for query routing.
 */
export const timelineEntries = pgTable("timeline_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Which collection: history, future, imported */
  collection: text("collection").notNull(),
  /** AES-256-GCM encrypted blob (base64) containing all entry data */
  encryptedBlob: text("encrypted_blob").notNull(),
  /** GCM nonce/IV (base64) */
  nonce: text("nonce").notNull(),
  /** Encryption type: 'pin' (direct AES with PIN-derived key) or 'hybrid' (RSA-wrapped per-entry AES key) */
  encryptionType: text("encryption_type").default("pin"),
  /** RSA-OAEP wrapped per-entry AES key (base64) — only for hybrid entries */
  wrappedKey: text("wrapped_key"),
  /** DB-level timestamp (NOT the event timestamp, which is encrypted) */
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

/**
 * What a read of the timeline filters and sorts by, one row per person, encrypted with the key their PIN makes
 * (lib/db/queries/timeline-index.ts). Made again when missing.
 */
export const timelineIndex = pgTable("timeline_index", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** AES-256-GCM encrypted JSON (base64) */
  encryptedIndex: text("encrypted_index").notNull(),
  /** GCM nonce/IV (base64) */
  nonce: text("nonce").notNull(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

// ============================================
// PIN & Encryption Keys
// ============================================

/**
 * User encryption keys — stores salt and verification hash.
 * The actual encryption key is derived from PIN + salt via PBKDF2
 * and only lives in memory during an active PIN session.
 */
export const userEncryptionKeys = pgTable("user_encryption_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  /** PBKDF2 salt (base64) */
  salt: text("salt").notNull(),
  /** Hash of derived key for PIN verification (base64) */
  keyHash: text("key_hash").notNull(),
  /** PBKDF2 iterations used */
  iterations: integer("iterations").notNull().default(600000),
  /** RSA-OAEP public key (SPKI, base64) — always available for hybrid encryption */
  publicKey: text("public_key"),
  /** RSA-OAEP private key encrypted with PIN-derived AES key (base64) */
  encryptedPrivateKey: text("encrypted_private_key"),
  /** AES-GCM nonce for the encrypted private key (base64) */
  privateKeyNonce: text("private_key_nonce"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

/**
 * PIN sessions — tracks active decryption sessions.
 * The derived key is stored encrypted in the session row,
 * protected by a session-specific random key stored only in the cookie.
 */
export const pinSessions = pgTable("pin_sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Session-encrypted derived key (base64) */
  encryptedDerivedKey: text("encrypted_derived_key").notNull(),
  /** Nonce for the session encryption (base64) */
  sessionNonce: text("session_nonce").notNull(),
  /** When this session expires */
  expiresAt: timestamp("expires_at", { mode: "date" }).notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Permissions
// ============================================

/**
 * App permissions — per-user allow/deny for each app resource.
 * Default deny: everything blocked unless explicitly granted.
 */
export const appPermissions = pgTable("app_permissions", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  /** App that was granted the permission */
  appId: text("app_id").notNull(),
  /** Permission string (e.g., "timeline:write") */
  permission: text("permission").notNull(),
  /** Whether permission is granted */
  granted: boolean("granted").default(false),
  /** When permission was granted */
  grantedAt: timestamp("granted_at", { mode: "date" }).defaultNow(),
  /** Grant type: persistent, once, session */
  grantType: text("grant_type").default("persistent"),
});

/**
 * Permission audit log — tracks all permission changes.
 */
export const permissionAudit = pgTable("permission_audit", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id"),
  /** App involved */
  appId: text("app_id").notNull(),
  /** Permission string */
  permission: text("permission").notNull(),
  /** Action: granted, revoked, denied, checked */
  action: text("action").notNull(),
  /** Who performed the action: user, admin, system */
  actor: text("actor").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Inter-App Communication
// ============================================

/**
 * Webhook subscriptions — apps subscribe to events from other apps.
 */
export const webhookSubscriptions = pgTable("webhook_subscriptions", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** App subscribing to the event */
  subscriberAppId: text("subscriber_app_id").notNull(),
  /** Event pattern (e.g., "photos:new-photo") */
  event: text("event").notNull(),
  /** Endpoint to deliver webhook to */
  endpoint: text("endpoint").notNull(),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

/**
 * Inter-app request log — tracks all inter-app communication.
 */
export const interAppLog = pgTable("inter_app_log", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id"),
  /** App that made the request */
  fromAppId: text("from_app_id").notNull(),
  /** App that received the request */
  toAppId: text("to_app_id").notNull(),
  /** Request type */
  requestType: text("request_type").notNull(),
  /** Whether request succeeded */
  success: boolean("success").default(false),
  /** Error message if failed */
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Apps' notifications into YouEye (docs/app-notifications.md)
// ============================================

/** What the Control Panel last said about each app's notifications. Tokens only as their SHA-256. */
export const appNotify = pgTable("app_notify", {
  appId: text("app_id").primaryKey(),
  /** Kept while they are off, so an app that still sends is told "off", not "wrong token". */
  tokenHash: text("token_hash"),
  enabled: boolean("enabled").notNull(),
  audience: text("audience").notNull(),
  /** The app can be asked who may see an item (`notify.items`). */
  items: boolean("items").notNull(),
  revision: bigint("revision", { mode: "number" }).notNull(),
  digest: text("digest").notNull(),
});

/** One person as an app's messages can name them: their own token's SHA-256 and the app's own id of them. */
export const appNotifyPerson = pgTable("app_notify_person", {
  appId: text("app_id").notNull(),
  personId: uuid("person_id").notNull(),
  tokenHash: text("token_hash"),
  account: text("account"),
}, (table) => [primaryKey({ columns: [table.appId, table.personId] })]);

/** Messages about one item of an app, until the Control Panel has asked the app who may see it. */
export const appNotifyWaiting = pgTable("app_notify_waiting", {
  id: uuid("id").primaryKey().defaultRandom(),
  appId: text("app_id").notNull(),
  item: text("item").notNull(),
  group: text("item_group"),
  title: text("title").notNull(),
  message: text("message"),
  link: text("link"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
});

// ============================================
// Gateway Request Log
// ============================================

/**
 * Gateway request log — tracks all inter-app API calls through the gateway.
 * Rolling window: oldest entries auto-deleted when count exceeds 10,000.
 */
export const gatewayRequests = pgTable("gateway_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** App that made the request */
  appSlug: text("app_slug").notNull(),
  /** API endpoint path */
  endpoint: text("endpoint").notNull(),
  /** HTTP method */
  method: text("method").notNull(),
  /** Response status code */
  statusCode: integer("status_code").notNull(),
  /** Request duration in milliseconds */
  durationMs: integer("duration_ms").notNull(),
  /** Whether the request was rate limited */
  rateLimited: boolean("rate_limited").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Settings
// ============================================

/**
 * User settings — per-user preferences stored as JSON.
 */
export const userSettings = pgTable("user_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  /** User preferences as JSON */
  settings: jsonb("settings")
    .$type<Record<string, unknown>>()
    .default({}),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

/**
 * System settings — global configuration for the YouEye instance.
 * Key-value store for domain, instance name, etc.
 */
/**
 * A setting's jsonb value, decoded once. postgres.js already decodes jsonb, and drizzle's `jsonb()` runs JSON.parse
 * again on a value that came back as a string: a server name that is itself JSON text lost its meaning (`"Quoted"`
 * came back without its quotes, `2024` as a number). Settings are the one table here with bare strings as values.
 * Writes go as JSON text, as `jsonb()` sends them.
 */
export const settingValue = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => value,
});

export const systemSettings = pgTable("system_settings", {
  /** Setting key (e.g., "domain", "instance_name") */
  key: text("key").primaryKey(),
  /** Setting value as JSON */
  value: settingValue("value").$type<unknown>(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

// ============================================
// WordArt Presets
// ============================================

/**
 * Saved WordArt designs — users can save/load named presets.
 * scope='user': private to the owner. scope='server': admin-created, visible to all.
 * Active WordArt is always a COPY in userSettings/systemSettings — deleting
 * a preset never breaks anyone's active style.
 */
export const wordartPresets = pgTable("wordart_presets", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  style: jsonb("style").$type<Record<string, unknown>>().notNull(),
  scope: text("scope").notNull().default("user"),
  /** Optional app ID — when set, preset is scoped to a specific app */
  appId: text("app_id"),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
});

// ============================================
// Themes
// ============================================

/**
 * Color values for shadcn/ui CSS custom properties.
 * Uses OKLCH format (e.g., "oklch(0.205 0 0)") matching
 * the shadcn/ui v4 color system.
 *
 * Each theme defines both light (:root) and dark (.dark) mode values.
 */
export interface ThemeColors {
  // Light mode
  background: string;
  foreground: string;
  card: string;
  cardForeground: string;
  popover: string;
  popoverForeground: string;
  primary: string;
  primaryForeground: string;
  secondary: string;
  secondaryForeground: string;
  muted: string;
  mutedForeground: string;
  accent: string;
  accentForeground: string;
  destructive: string;
  destructiveForeground: string;
  border: string;
  input: string;
  ring: string;
  // Dark mode
  darkBackground: string;
  darkForeground: string;
  darkCard: string;
  darkCardForeground: string;
  darkPopover: string;
  darkPopoverForeground: string;
  darkPrimary: string;
  darkPrimaryForeground: string;
  darkSecondary: string;
  darkSecondaryForeground: string;
  darkMuted: string;
  darkMutedForeground: string;
  darkAccent: string;
  darkAccentForeground: string;
  darkDestructive: string;
  darkDestructiveForeground: string;
  darkBorder: string;
  darkInput: string;
  darkRing: string;
}

/**
 * Themes table — stores color themes (presets + user-created).
 * Each theme contains OKLCH CSS variable values for shadcn/ui components.
 */
export const themes = pgTable("themes", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Theme display name (e.g., "Violet", "Ocean") */
  name: text("name").notNull(),
  /** OKLCH color values for all CSS custom properties */
  colors: jsonb("colors").$type<ThemeColors>().notNull(),
  /** Whether this is a built-in preset (cannot be deleted/edited) */
  isPreset: boolean("is_preset").default(false),
  /** User who created this theme (null for presets) */
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { mode: "date" }).defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});

/**
 * User theme preferences — tracks which theme each user has selected.
 * One active theme per user.
 */
export const userThemePreferences = pgTable("user_theme_preferences", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** User this preference belongs to (unique per user) */
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  /** Currently active theme */
  themeId: uuid("theme_id")
    .notNull()
    .references(() => themes.id, { onDelete: "cascade" }),
  /** Optional per-app theme overrides (stretch goal) */
  appOverrides: jsonb("app_overrides").$type<Record<string, string>>().default({}),
  updatedAt: timestamp("updated_at", { mode: "date" }).defaultNow(),
});
