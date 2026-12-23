/**
 * TypeScript face of the print engine (Android only).
 *
 * Resolved at runtime through `src/print/engine.ts` with
 * `requireOptionalNativeModule('PrintArena')`, so the bundle still runs in
 * the web preview. The native surface is written down once, here.
 */

import { requireNativeModule } from 'expo-modules-core';

const PrintArena = requireNativeModule('PrintArena');

export default PrintArena;
