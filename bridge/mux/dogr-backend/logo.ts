// dogr-backend's mark: reuses the core mark from ../herdr-core/logo.ts.
// Satisfies logo.test.ts invariants (standalone viewBox SVG, no scripts, < 4 KB).
import { HERDR_CORE_LOGO_SVG } from "../herdr-core/logo.ts";

/** SVG mark served at `/api/mux/logo.svg` for dogr-backend. */
export const DOGR_BACKEND_LOGO_SVG: string = HERDR_CORE_LOGO_SVG;
