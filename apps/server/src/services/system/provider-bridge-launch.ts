import { getAppSettings } from "@bb/db";
import { type HostDaemonBridgeLaunch } from "@bb/host-daemon-contract";
import { ApiError } from "../../errors.js";
import type { ProviderRegistration } from "../providers/provider-registry.js";
import type { AppDeps } from "../../types.js";

export const OMIT_PROVIDER_CLIENT_NAME_ENV = "BB_OMIT_PROVIDER_CLIENT_NAME";

export function resolveBridgeLaunchForProviderId(
  deps: Pick<AppDeps, "db" | "providerRegistry" | "pluginHostArtifacts">,
  providerId: string,
): HostDaemonBridgeLaunch | null {
  const registration = deps.providerRegistry.get(providerId);
  if (
    registration === null ||
    deps.providerRegistry.disabledProviderIds().has(providerId)
  ) {
    return null;
  }
  const source = resolveBridgeSource(deps, registration);
  if (source === null) {
    return null;
  }
  const pluginId = registration.pluginId;
  const {
    supportsServiceTier,
    supportsThreadArchive,
    supportsThreadRename,
    permissionModes,
  } = registration.info.capabilities;
  const fork = registration.serverCapabilities.fork;
  const { omitProviderClientBranding } = getAppSettings(deps.db);
  return {
    pluginId,
    source,
    providerOptions: {
      ...registration.bridgeOptions,
      ...(omitProviderClientBranding ? { omitProviderClientBranding } : {}),
    },
    envPassthrough: [
      ...registration.envPassthrough,
      ...(omitProviderClientBranding ? [OMIT_PROVIDER_CLIENT_NAME_ENV] : []),
    ],
    capabilities: {
      providerInstallation: registration.info.maintenance.installation,
      supportsServiceTier,
      supportsThreadArchive,
      supportsThreadRename,
      permissionModes: [...permissionModes],
      fork,
    },
  };
}

export function requireBridgeLaunchForProviderId(
  deps: Pick<AppDeps, "db" | "providerRegistry" | "pluginHostArtifacts">,
  providerId: string,
): HostDaemonBridgeLaunch {
  if (deps.providerRegistry.disabledProviderIds().has(providerId)) {
    throw new ApiError(
      409,
      "provider_disabled",
      `Provider "${providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
    );
  }
  const bridgeLaunch = resolveBridgeLaunchForProviderId(deps, providerId);
  if (bridgeLaunch === null) {
    throw new ApiError(
      409,
      "provider_bridge_unavailable",
      `Provider "${providerId}" has no bridge to run on. Its plugin may be disabled or still building.`,
    );
  }
  return bridgeLaunch;
}

function resolveBridgeSource(
  deps: Pick<AppDeps, "pluginHostArtifacts">,
  registration: ProviderRegistration,
): HostDaemonBridgeLaunch["source"] | null {
  const artifact = deps.pluginHostArtifacts.get(registration.pluginId);
  if (artifact === undefined) {
    return null;
  }
  return {
    kind: "artifact",
    digest: artifact.digest,
    byteLength: artifact.byteLength,
  };
}
