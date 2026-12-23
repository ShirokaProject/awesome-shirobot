// Requirements come from release assembly references, never from source declarations.
export function marketCompatibility(contract) {
  const frameworks = contract?.frameworks ?? [];
  return {
    // Keep the v1 string fields readable without inventing a host product range.
    shirobot: "unknown",
    framework: frameworks.length === 1 ? frameworks[0].replace(/^\.NETCoreApp,Version=v/, "net") : "unknown",
    status: contract?.status ?? "unknown",
    message: contract?.message ?? "No release asset to inspect.",
    abi: contract?.abi ?? {},
    frameworks,
    assemblies: (contract?.assemblies ?? []).map(({ minimumApi, testedApi, ...assembly }) => assembly),
  };
}

// Used only for discovery. Missing metadata must not turn into a claim of general support.
export function inferPluginModels({ abi, status }) {
  const models = Object.keys(abi ?? {})
    .filter(name => /^ShiroBot\.Model\..+/i.test(name))
    .map(name => name.slice("ShiroBot.Model.".length));
  if (models.length) return models;
  if (status === "verified" && abi?.["ShiroBot.SDK"]?.trim()) return [];
  return undefined;
}

const modelNamePattern = /^[A-Za-z][A-Za-z0-9_-]*$/;

function validModels(value) {
  return Array.isArray(value) && value.every(name => typeof name === "string" && modelNamePattern.test(name));
}

/**
 * Precedence:
 * 1. Explicit list.json declaration (dependencyOnly or models)
 * 2. Release DLL [BotPlugin(Models = ..., DependencyOnly = ...)] metadata
 * 3. Fallback inference from release ABI references (marked modelsInferred: true when platform Models are inferred)
 */
export function resolvePluginModels(plugin, contract, compatibility) {
  if (plugin.dependencyOnly === true) return { dependencyOnly: true };
  if (plugin.models !== undefined) return { models: plugin.models, modelsInferred: false };

  const declared = contract?.plugin;
  if (declared?.dependencyOnly === true && plugin.dependencyOnly !== false) {
    return { dependencyOnly: true };
  }
  if (validModels(declared?.models)) {
    return { models: declared.models, modelsInferred: false };
  }

  const inferred = inferPluginModels(compatibility);
  if (inferred === undefined) return { models: undefined, modelsInferred: false };
  return { models: inferred, modelsInferred: inferred.length > 0 };
}

// Same targets and fallbacks as the host. Never substitute glibc assets on musl.
export const hostRids = ["win", "linux", "linux-musl", "osx"].flatMap(os => [os + "-x64", os + "-arm64"]);

function supports(rids, target) {
  const os = target.slice(0, target.lastIndexOf("-"));
  return rids.some(rid => [target, os, "any"].includes(rid.toLowerCase()));
}

export function pluginNative(declaration, inventory, attachment) {
  const { nuget = {}, bundled = [], archive = [] } = inventory ?? {};
  if (archive.length && attachment) throw new Error("native.zip is present both inside the plugin and on the release");
  const packages = Object.keys(nuget);
  const sources = [];
  if (packages.length) sources.push("nuget");
  if (bundled.length || archive.length) sources.push("bundled");
  if (attachment) sources.push("attachment");
  if (!sources.length) return declaration;

  // A NuGet dependency may be split into packages per OS. Only the author can confirm
  // those alternatives. Without a declaration, require every package to cover the RID.
  const groups = [bundled, archive, attachment].filter(group => group?.length);
  if (packages.length) groups.push(...(declaration ? [Object.values(nuget).flat()] : Object.values(nuget)));
  const targets = hostRids.filter(rid => groups.every(group => supports(group, rid)));
  const rids = declaration?.rids ?? targets;
  if (!rids.length || rids.some(rid => !targets.includes(rid)))
    throw new Error("Check native.rids against the release files and NuGet runtime manifest");
  return { rids, sources, packages };
}
