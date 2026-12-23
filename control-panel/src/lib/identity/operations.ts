/**
 * Every module that names operations of YouEye ID's internal API (lib/identity/internal-api.ts), loaded by the route
 * that serves it so each name is registered before the first call. A module that calls `identityOperation` is listed
 * here (tests/identity-internal-api.spec.ts checks it).
 */
import './store';
import './tokens';
import './removal';
import './copy';
import './ping';
import './prune';
import './agents';
import './agent-apps';
import './agent-timeline';
import '@/lib/admission/store';
import '@/lib/admission/management';
import '@/lib/admission/backup';
import '@/lib/admission/logout';
import '@/lib/admission/projection';
import '@/lib/admission/lifecycle';
import '@/lib/admission/retained-data';
import '@/lib/admission/lookups';
import '@/lib/copy/admission';
