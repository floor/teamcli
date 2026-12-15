import { profileFor, resolveModelOverride } from './profile.ts';

/** Canonical fields for a provider ID or declaration, within the seat's declared vendor.
 * Unknown providers, ambiguous models and contradictory explicit versions stay unnormalized. */
export function canonicalProviderModel(seat: { cli: string; vendor: string; model: string; version?: string }): { model: string; version: string } | null {
  const profile = profileFor(seat.cli);
  if (!profile?.vendors.some(entry => entry.name.toLowerCase() === seat.vendor.trim().toLowerCase())) return null;
  const vendor = seat.vendor.trim(), model = seat.model.trim(), version = seat.version?.trim();
  const resolved = (version ? resolveModelOverride(profile, `${model} ${version}`, version, vendor) : null)
    ?? resolveModelOverride(profile, model, version, vendor);
  if (!resolved || (version && version.toLowerCase() !== resolved.version.toLowerCase())) return null;
  return { model: resolved.model, version: resolved.version };
}
