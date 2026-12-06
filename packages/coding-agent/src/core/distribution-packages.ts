import distributionDefaults from "./distribution-defaults.json" with { type: "json" };
import type { PackageSource } from "./settings-schema.ts";

/** Packages offered by the downstream CLI without writing declarations into the user's settings. */
export const DISTRIBUTION_PACKAGES: readonly PackageSource[] = distributionDefaults.packages;
