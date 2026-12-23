#!/usr/bin/env node

import { createHash } from "node:crypto";
import { appendFile, readFile, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";
import { inspectAsset } from "./inspect-asset.mjs";
import { hostRids, marketCompatibility, pluginNative, resolvePluginModels } from "./market-compatibility.mjs";
import { repositoryLicense } from "./repository-license.mjs";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = resolve(rootDir, "list.json");
const schemaPath = resolve(rootDir, "schema/list.v1.schema.json");
const outputPath = resolve(rootDir, "dist/marketplace.v1.json");
const checksumPath = `${outputPath}.sha256`;
const adaptersSourcePath = resolve(rootDir, "adapters.json");
const adaptersSchemaPath = resolve(rootDir, "schema/adapters.v1.schema.json");
const adaptersOutputPath = resolve(rootDir, "dist/adapters.v1.json");
const adaptersChecksumPath = `${adaptersOutputPath}.sha256`;
const validateOnly = process.argv.includes("--validate-only");
const concurrency = Number(process.env.MARKET_CONCURRENCY ?? 8);
const unknownArguments = process.argv.slice(2).filter((argument) => argument !== "--validate-only");

class GitHubHttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

try {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error("MARKET_CONCURRENCY must be an integer between 1 and 16");
  }
  if (unknownArguments.length > 0) {
    throw new Error(`Unknown argument(s): ${unknownArguments.join(", ")}`);
  }

  const source = await readJson(sourcePath, "source list");
  const schema = await readJson(schemaPath, "JSON Schema");
  const adaptersSource = await readJson(adaptersSourcePath, "adapter source list");
  const adaptersSchema = await readJson(adaptersSchemaPath, "adapter JSON Schema");

  if (schema.$id !== "https://raw.githubusercontent.com/ShirokaProject/awesome-shirobot/main/schema/list.v1.schema.json") {
    throw new Error("schema/list.v1.schema.json has an unexpected or missing $id");
  }
  if (adaptersSchema.$id !== "https://raw.githubusercontent.com/ShirokaProject/awesome-shirobot/main/schema/adapters.v1.schema.json") {
    throw new Error("schema/adapters.v1.schema.json has an unexpected or missing $id");
  }

  const validatedPlugins = validateSource(source);
  const validatedAdapters = validateAdaptersSource(adaptersSource);
  const resolutionResults = await settleWithConcurrency(
    [...validatedPlugins, ...validatedAdapters],
    concurrency,
    ({ plugin, adapter, repository, assetMatcher }) => resolvePlugin(plugin ?? adapter, repository, assetMatcher),
  );
  const pluginResolutionResults = resolutionResults.slice(0, validatedPlugins.length);
  const adapterResolutionResults = resolutionResults.slice(validatedPlugins.length);

  const failures = [...pluginResolutionResults
    .map((result, index) => ({ result, item: validatedPlugins[index].plugin })), ...adapterResolutionResults
    .map((result, index) => ({ result, item: validatedAdapters[index].adapter }))]
    .filter(({ result }) => result.status === "rejected")
    .map(({ result, item }) => `- ${item.id}: ${formatError(result.reason)}`);

  if (failures.length > 0) {
    throw new Error(`GitHub release validation failed:\n${failures.join("\n")}`);
  }

  const plugins = pluginResolutionResults
    .map((result) => result.value)
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  const adapters = adapterResolutionResults
    .map((result) => result.value)
    .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

  for (const item of [...plugins, ...adapters]) {
    if (item.license === "NOASSERTION") {
      console.warn(`Warning: ${item.id}: GitHub did not identify a repository license; generated license is NOASSERTION.`);
    }
    if (item.health.status !== "available") {
      console.warn(`Warning: ${item.id}: ${item.health.message}`);
    }
    if (item.compatibility.status === "unknown") {
      console.warn(`Warning: ${item.id}: ${item.compatibility.message}`);
    }
  }

  if (validateOnly) {
    console.log(`Validated list.json and adapters.json, repository URLs, and GitHub releases for ${plugins.length} plugins and ${adapters.length} adapters.`);
  } else {
    await writeMarketplace(plugins);
    await writeAdapters(adapters);
    const unavailableRepositories = [...plugins, ...adapters]
      .filter((item) => item.health.status === "repository-unavailable");
    if (process.env.GITHUB_STEP_SUMMARY && unavailableRepositories.length > 0) {
      const lines = unavailableRepositories.map((item) => `- \`${item.kind}/${item.id}\` · ${item.health.message}`);
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `## Marketplace entries without downloads\n\n${lines.join("\n")}\n`);
    }
  }
} catch (error) {
  console.error(`Marketplace build failed: ${formatError(error)}`);
  process.exitCode = 1;
}

function validateSource(value) {
  const errors = [];

  if (!checkObject(value, "list.json", ["$schema", "schemaVersion", "plugins"], ["$schema", "schemaVersion", "plugins"], errors)) {
    throwValidationErrors(errors);
  }

  if (value.$schema !== "./schema/list.v1.schema.json") {
    errors.push('list.json.$schema must be "./schema/list.v1.schema.json"');
  }
  if (value.schemaVersion !== 1) {
    errors.push("list.json.schemaVersion must be 1");
  }
  if (!Array.isArray(value.plugins) || value.plugins.length === 0) {
    errors.push("list.json.plugins must be a non-empty array");
    throwValidationErrors(errors);
  }
  if (value.plugins.length > 200) {
    errors.push("list.json.plugins must contain at most 200 entries");
  }

  const ids = new Set();
  const repositories = new Set();
  const validated = [];

  for (const [index, plugin] of value.plugins.entries()) {
    const path = `list.json.plugins[${index}]`;
    const requiredKeys = [
      "id",
      "kind",
      "name",
      "description",
      "category",
      "authors",
      "repository",
      "release",
      "deprecated",
    ];
    const allowedKeys = [...requiredKeys, "models", "native", "dependencyOnly", "deprecationReason"];

    if (!checkObject(plugin, path, requiredKeys, allowedKeys, errors)) {
      continue;
    }

    checkString(plugin.id, `${path}.id`, errors, { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, maxLength: 100 });
    if (plugin.kind !== "plugin") {
      errors.push(`${path}.kind must be "plugin"; adapters are not part of this marketplace list`);
    }
    checkString(plugin.name, `${path}.name`, errors, { maxLength: 100 });
    checkString(plugin.description, `${path}.description`, errors, { maxLength: 500 });
    checkString(plugin.category, `${path}.category`, errors, { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, maxLength: 100 });
    if (plugin.dependencyOnly !== undefined && typeof plugin.dependencyOnly !== "boolean") {
      errors.push(`${path}.dependencyOnly must be a boolean`);
    }
    if (plugin.native !== undefined && checkObject(plugin.native, `${path}.native`, ["rids"], ["rids"], errors)) {
      const { rids } = plugin.native;
      if (!Array.isArray(rids) || !rids.length || new Set(rids).size !== rids.length || rids.some(rid => !hostRids.includes(rid)))
        errors.push(`${path}.native.rids must contain distinct host RIDs: ${hostRids.join(", ")}`);
    }
    if (plugin.models !== undefined) {
      if (plugin.dependencyOnly) errors.push(`${path}.models must be omitted for dependency-only plugins`);
      else checkModels(plugin.models, `${path}.models`, errors);
    }
    checkAuthors(plugin.authors, `${path}.authors`, errors);
    const assetMatcher = checkRelease(plugin.release, `${path}.release`, errors);

    if (typeof plugin.deprecated !== "boolean") {
      errors.push(`${path}.deprecated must be a boolean`);
    }
    if (plugin.deprecated === true) {
      checkString(plugin.deprecationReason, `${path}.deprecationReason`, errors, { maxLength: 500 });
    } else if (plugin.deprecationReason !== undefined) {
      checkString(plugin.deprecationReason, `${path}.deprecationReason`, errors, { maxLength: 500 });
    }

    let repository;
    try {
      repository = parseRepository(plugin.repository);
    } catch (error) {
      errors.push(`${path}.repository ${formatError(error)}`);
    }

    if (typeof plugin.id === "string") {
      const canonicalId = plugin.id.toLowerCase();
      if (ids.has(canonicalId)) {
        errors.push(`${path}.id duplicates another plugin ID: ${plugin.id}`);
      }
      ids.add(canonicalId);
    }

    if (repository) {
      if (repositories.has(repository.canonical)) {
        errors.push(`${path}.repository duplicates another repository: ${plugin.repository}`);
      }
      repositories.add(repository.canonical);
    }

    if (repository && assetMatcher) {
      validated.push({ plugin, repository, assetMatcher });
    }
  }

  throwValidationErrors(errors);
  return validated;
}

function validateAdaptersSource(value) {
  const errors = [];

  if (!checkObject(value, "adapters.json", ["$schema", "schemaVersion", "adapters"], ["$schema", "schemaVersion", "adapters"], errors)) {
    throwValidationErrors(errors);
  }
  if (value.$schema !== "./schema/adapters.v1.schema.json") {
    errors.push('adapters.json.$schema must be "./schema/adapters.v1.schema.json"');
  }
  if (value.schemaVersion !== 1) {
    errors.push("adapters.json.schemaVersion must be 1");
  }
  if (!Array.isArray(value.adapters)) {
    errors.push("adapters.json.adapters must be an array");
    throwValidationErrors(errors);
  }
  if (value.adapters.length > 200) {
    errors.push("adapters.json.adapters must contain at most 200 entries");
  }

  const ids = new Set();
  const repositories = new Set();
  const validated = [];
  for (const [index, adapter] of value.adapters.entries()) {
    const path = `adapters.json.adapters[${index}]`;
    const requiredKeys = ["id", "kind", "name", "description", "authors", "repository", "platform", "protocol", "release", "deprecated"];
    if (!checkObject(adapter, path, requiredKeys, [...requiredKeys, "deprecationReason"], errors)) {
      continue;
    }

    checkString(adapter.id, `${path}.id`, errors, { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, maxLength: 100 });
    if (adapter.kind !== "adapter") errors.push(`${path}.kind must be "adapter"`);
    checkString(adapter.name, `${path}.name`, errors, { maxLength: 100 });
    checkString(adapter.description, `${path}.description`, errors, { maxLength: 500 });
    checkAuthors(adapter.authors, `${path}.authors`, errors);
    checkString(adapter.platform, `${path}.platform`, errors, { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, maxLength: 100 });
    checkString(adapter.protocol, `${path}.protocol`, errors, { pattern: /^[a-z0-9]+(?:-[a-z0-9]+)*$/, maxLength: 100 });
    const assetMatcher = checkRelease(adapter.release, `${path}.release`, errors);
    if (typeof adapter.deprecated !== "boolean") errors.push(`${path}.deprecated must be a boolean`);
    if (adapter.deprecated === true || adapter.deprecationReason !== undefined) {
      checkString(adapter.deprecationReason, `${path}.deprecationReason`, errors, { maxLength: 500 });
    }

    let repository;
    try {
      repository = parseRepository(adapter.repository);
    } catch (error) {
      errors.push(`${path}.repository ${formatError(error)}`);
    }
    if (typeof adapter.id === "string") {
      const canonicalId = adapter.id.toLowerCase();
      if (ids.has(canonicalId)) errors.push(`${path}.id duplicates another adapter ID: ${adapter.id}`);
      ids.add(canonicalId);
    }
    if (repository) {
      if (repositories.has(repository.canonical)) errors.push(`${path}.repository duplicates another repository: ${adapter.repository}`);
      repositories.add(repository.canonical);
    }
    if (repository && assetMatcher) validated.push({ adapter, repository, assetMatcher });
  }

  throwValidationErrors(errors);
  return validated;
}

async function settleWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function run() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;

      try {
        results[index] = { status: "fulfilled", value: await worker(items[index], index) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

function checkAuthors(value, path, errors) {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${path} must be a non-empty array`);
    return;
  }

  const names = new Set();
  for (const [index, author] of value.entries()) {
    const authorPath = `${path}[${index}]`;
    if (!checkObject(author, authorPath, ["name"], ["name", "url"], errors)) {
      continue;
    }
    checkString(author.name, `${authorPath}.name`, errors, { maxLength: 100 });
    if (typeof author.name === "string") {
      const canonicalName = author.name.toLowerCase();
      if (names.has(canonicalName)) {
        errors.push(`${authorPath}.name duplicates another author: ${author.name}`);
      }
      names.add(canonicalName);
    }
    if (author.url !== undefined) {
      checkHttpsUrl(author.url, `${authorPath}.url`, errors);
    }
  }
}

function checkRelease(value, path, errors) {
  if (!checkObject(value, path, ["required", "assetPattern"], ["required", "assetPattern"], errors)) {
    return undefined;
  }

  if (typeof value.required !== "boolean") {
    errors.push(`${path}.required must be a boolean`);
  }
  checkString(value.assetPattern, `${path}.assetPattern`, errors, { maxLength: 200 });

  if (typeof value.assetPattern !== "string") {
    return undefined;
  }
  if (value.assetPattern.includes("/") || value.assetPattern.includes("\\")) {
    errors.push(`${path}.assetPattern must match a file name, not a path`);
    return undefined;
  }
  if (!value.assetPattern.includes(".")) {
    errors.push(`${path}.assetPattern must include a file extension`);
    return undefined;
  }
  if (/[^\x20-\x7e]/.test(value.assetPattern)) {
    errors.push(`${path}.assetPattern must contain printable ASCII only`);
    return undefined;
  }

  return globMatcher(value.assetPattern);
}

function checkObject(value, path, requiredKeys, allowedKeys, errors) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push(`${path} must be an object`);
    return false;
  }

  for (const key of requiredKeys) {
    if (!Object.hasOwn(value, key)) {
      errors.push(`${path}.${key} is required`);
    }
  }
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) {
      errors.push(`${path}.${key} is not allowed`);
    }
  }
  return true;
}

function checkString(value, path, errors, { pattern, maxLength } = {}) {
  if (typeof value !== "string" || value.trim().length === 0) {
    errors.push(`${path} must be a non-empty string`);
    return;
  }
  if (value !== value.trim()) {
    errors.push(`${path} must not have leading or trailing whitespace`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    errors.push(`${path} must not exceed ${maxLength} characters`);
  }
  if (pattern && !pattern.test(value)) {
    errors.push(`${path} has an invalid format`);
  }
}

function checkModels(models, path, errors) {
  if (!Array.isArray(models)) {
    errors.push(`${path} must be an array of Model names`);
    return;
  }
  const seen = new Set();
  for (const [index, name] of models.entries()) {
    checkString(name, `${path}[${index}]`, errors, { pattern: /^[A-Za-z][A-Za-z0-9_-]*$/ });
    if (typeof name !== "string") continue;
    const key = name.toLowerCase();
    if (seen.has(key)) errors.push(`${path}[${index}] duplicates Model ${name}`);
    seen.add(key);
  }
}

function checkHttpsUrl(value, path, errors) {
  checkString(value, path, errors, { maxLength: 500 });
  if (typeof value !== "string") {
    return;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) {
      errors.push(`${path} must be an HTTPS URL without credentials`);
    }
  } catch {
    errors.push(`${path} must be a valid URL`);
  }
}

function parseRepository(value) {
  if (typeof value !== "string") {
    throw new Error("must be a string");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("must be a valid URL");
  }

  if (url.protocol !== "https:") {
    throw new Error("must use HTTPS");
  }
  if (url.hostname !== "github.com") {
    throw new Error("must use github.com");
  }
  if (url.username || url.password || url.port || url.search || url.hash) {
    throw new Error("must not contain credentials, a port, query parameters, or a fragment");
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2 || url.pathname !== `/${parts[0]}/${parts[1]}`) {
    throw new Error("must have the canonical form https://github.com/OWNER/REPOSITORY");
  }

  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner)) {
    throw new Error("has an invalid GitHub owner");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(repo) || repo.endsWith(".git")) {
    throw new Error("has an invalid GitHub repository name");
  }

  return {
    owner,
    repo,
    canonical: `${owner}/${repo}`.toLowerCase(),
  };
}

function globMatcher(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+.-]/g, "\\$&");
  const expression = escaped.replaceAll("*", ".*").replaceAll("?", ".");
  return new RegExp(`^${expression}$`);
}

async function resolvePlugin(plugin, repository, assetMatcher) {
  const repositoryUrl = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  let releases;
  let metadata;
  try {
    metadata = await githubJson(repositoryUrl);
    if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("GitHub repository API returned a non-object response");
    }
    if (metadata.private === true || ["private", "internal"].includes(metadata.visibility)) {
      return unavailableRepository(plugin, "GitHub repository is not public.");
    }
    releases = await fetchReleases(repository);
  } catch (error) {
    if (!(error instanceof GitHubHttpError) || error.status !== 404 || validateOnly) throw error;
    return unavailableRepository(plugin, "GitHub repository or its releases returned HTTP 404.");
  }
  // License is generated for plugins and adapters alike, including entries without a release.
  plugin = { ...plugin, license: repositoryLicense(metadata) };
  const release = releases
    .filter((candidate) => candidate?.draft === false && candidate?.prerelease === false)
    .sort((left, right) => releaseTimestamp(right) - releaseTimestamp(left))[0];

  if (!release) {
    return unavailable(plugin, "no-release", "No non-draft GitHub release was found.");
  }

  const releaseTag = requireString(release.tag_name, "release tag_name");
  const version = releaseTag.replace(/^v(?=\d)/i, "");
  const publishedAt = requireDate(release.published_at ?? release.created_at, "release published_at");
  const pageUrl = requireGithubReleaseUrl(release.html_url, repository, "release html_url");
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const isNative = name => plugin.kind === "plugin" && name.toLowerCase() === "native.zip";
  const matchesMain = name => !isNative(name) && assetMatcher.test(name);
  const uploaded = assets.filter(asset => asset?.state === "uploaded" && typeof asset.name === "string");
  const matchingAssets = uploaded.filter(asset => matchesMain(asset.name));
  const companions = uploaded.filter(asset => isNative(asset.name));
  if (companions.length > 1) throw new Error("Multiple native.zip assets on the same release");
  const releaseBase = {
    required: plugin.release.required,
    assetPattern: plugin.release.assetPattern,
    version,
    prerelease: release.prerelease === true,
    publishedAt,
    pageUrl,
    downloadCount: null,
    asset: null,
  };

  if (matchingAssets.length === 0) {
    return unavailable(
      plugin,
      "asset-missing",
      `Latest release ${version} has no uploaded asset matching ${JSON.stringify(plugin.release.assetPattern)}.`,
      releaseBase,
    );
  }
  if (matchingAssets.length > 1) {
    return unavailable(
      plugin,
      "asset-ambiguous",
      `Latest release ${version} has ${matchingAssets.length} uploaded assets matching ${JSON.stringify(plugin.release.assetPattern)}.`,
      releaseBase,
    );
  }

  async function inspect(asset) {
    const size = requireNonNegativeInteger(asset.size, "release asset size");
    const url = requireGithubReleaseUrl(asset.browser_download_url, repository, "release asset browser_download_url");
    const expected = /^sha256:[a-f0-9]{64}$/i.test(asset.digest) ? asset.digest : undefined;
    const name = requireString(asset.name, "release asset name");
    const { digest, contract } = await inspectAsset(url, size, expected, name);
    return { file: { name, url, size, digest }, contract };
  }

  requireNonNegativeInteger(matchingAssets[0].download_count, "release asset download_count");
  const { file: asset, contract } = await inspect(matchingAssets[0]);
  const companion = companions.length ? await inspect(companions[0]) : null;
  if (companion && (!companion.contract.native?.archive?.length ||
      companion.file.url !== new URL(companion.file.name, asset.url).href))
    throw new Error("Expected a valid native.zip alongside the plugin on the same release");

  if (plugin.kind === "plugin") {
    const native = pluginNative(plugin.native, contract.native, companion?.contract.native.archive);
    if (native) plugin = { ...plugin, native };
  }
  return marketPlugin(plugin, {
    ...releaseBase,
    downloadCount: totalDownloads(releases, matchesMain),
    asset,
    ...(companion && { nativeAsset: companion.file }),
  }, "available", "Latest release asset is available.", contract);
}

function totalDownloads(releases, matchesMain) {
  let total = 0;
  for (const release of releases) {
    if (release?.draft !== false || release?.prerelease !== false || !Array.isArray(release.assets)) continue;
    for (const asset of release.assets) {
      if (asset?.state !== "uploaded" || typeof asset.name !== "string" || !matchesMain(asset.name)) continue;
      if (Number.isSafeInteger(asset.download_count) && asset.download_count >= 0) total += asset.download_count;
    }
  }
  return total;
}

function unavailable(plugin, status, message, release = undefined) {
  if (plugin.release.required) {
    throw new Error(message);
  }

  return marketPlugin(plugin, release ?? emptyRelease(plugin), status, message);
}

function unavailableRepository(plugin, message) {
  if (validateOnly) throw new Error(message);
  return marketPlugin({ ...plugin, license: "NOASSERTION" }, emptyRelease(plugin), "repository-unavailable", message);
}

function emptyRelease(plugin) {
  return {
    required: plugin.release.required,
    assetPattern: plugin.release.assetPattern,
    version: null,
    prerelease: false,
    publishedAt: null,
    pageUrl: null,
    downloadCount: null,
    asset: null,
  };
}

function marketPlugin(plugin, release, status, message, contract) {
  const { release: ignoredReleasePolicy, ...metadata } = plugin;
  const compatibility = marketCompatibility(contract);
  if (plugin.kind === "plugin") {
    const resolved = resolvePluginModels(plugin, contract, compatibility);
    if (resolved.dependencyOnly) {
      metadata.dependencyOnly = true;
      delete metadata.models;
    } else if (resolved.models !== undefined) {
      metadata.models = resolved.models;
      if (resolved.modelsInferred) metadata.modelsInferred = true;
    }
  }
  return {
    ...metadata,
    compatibility,
    release,
    health: {
      status,
      message,
    },
  };
}

async function fetchReleases({ owner, repo }) {
  const releases = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100&page=${page}`;
    const batch = await githubJson(url);
    if (!Array.isArray(batch)) {
      throw new Error("GitHub releases API returned a non-array response");
    }
    releases.push(...batch);
    if (batch.length < 100) {
      return releases;
    }
  }
  throw new Error("GitHub repository has more than 1,000 releases; refusing an incomplete result");
}

async function githubJson(url) {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "awesome-shirobot-market-builder/1",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new Error(`GitHub API request failed for ${url}: ${formatError(error)}`);
  }

  const body = await response.text();
  if (!response.ok) {
    let detail = body.slice(0, 500);
    try {
      detail = JSON.parse(body).message ?? detail;
    } catch {
      // Keep the response text when GitHub did not return JSON.
    }
    const rateLimit = response.headers.get("x-ratelimit-remaining");
    const rateSuffix = rateLimit === null ? "" : `; rate limit remaining: ${rateLimit}`;
    throw new GitHubHttpError(response.status, `GitHub API returned HTTP ${response.status} for ${url}: ${detail}${rateSuffix}`);
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`GitHub API returned invalid JSON for ${url}`);
  }
}

function releaseTimestamp(release) {
  const value = Date.parse(release?.published_at ?? release?.created_at ?? "");
  return Number.isNaN(value) ? Number.NEGATIVE_INFINITY : value;
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} is missing or invalid`);
  }
  return value;
}

function requireDate(value, label) {
  const text = requireString(value, label);
  const timestamp = Date.parse(text);
  if (Number.isNaN(timestamp)) {
    throw new Error(`${label} is not a valid date`);
  }
  return new Date(timestamp).toISOString();
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${label} is missing or invalid`);
  }
  return value;
}

function requireGithubReleaseUrl(value, repository, label) {
  const text = requireString(value, label);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} is not a valid URL`);
  }

  const expectedPrefix = `/${repository.owner}/${repository.repo}/releases/`.toLowerCase();
  if (
    url.protocol !== "https:"
    || url.hostname !== "github.com"
    || url.username
    || url.password
    || url.port
    || url.search
    || url.hash
    || !url.pathname.toLowerCase().startsWith(expectedPrefix)
  ) {
    throw new Error(`${label} is not a safe GitHub release URL for ${repository.owner}/${repository.repo}`);
  }
  return url.href;
}

async function writeMarketplace(plugins) {
  const stableDocument = {
    schemaVersion: 1,
    source: "https://github.com/ShirokaProject/awesome-shirobot/blob/main/list.json",
    plugins,
  };
  const previous = await readOptionalJson(outputPath);
  const previousStable = previous && typeof previous === "object"
    ? {
        schemaVersion: previous.schemaVersion,
        source: previous.source,
        plugins: previous.plugins,
      }
    : undefined;
  const previousDateIsValid = typeof previous?.generatedAt === "string"
    && !Number.isNaN(Date.parse(previous.generatedAt));
  const generatedAt = previousDateIsValid && isDeepStrictEqual(previousStable, stableDocument)
    ? previous.generatedAt
    : new Date().toISOString();
  const document = {
    schemaVersion: stableDocument.schemaVersion,
    generatedAt,
    source: stableDocument.source,
    plugins: stableDocument.plugins,
  };
  const output = `${JSON.stringify(document, null, 2)}\n`;
  const checksum = createHash("sha256").update(output).digest("hex");
  const checksumFile = `${checksum}  marketplace.v1.json\n`;

  await mkdir(dirname(outputPath), { recursive: true });
  const outputChanged = await writeIfChanged(outputPath, output);
  const checksumChanged = await writeIfChanged(checksumPath, checksumFile);
  console.log(
    outputChanged || checksumChanged
      ? `Wrote dist/marketplace.v1.json for ${plugins.length} plugins.`
      : `Marketplace is unchanged for ${plugins.length} plugins.`,
  );
}

async function writeAdapters(adapters) {
  const stableDocument = {
    schemaVersion: 1,
    source: "https://github.com/ShirokaProject/awesome-shirobot/blob/main/adapters.json",
    adapters,
  };
  const previous = await readOptionalJson(adaptersOutputPath);
  const previousStable = previous && typeof previous === "object"
    ? { schemaVersion: previous.schemaVersion, source: previous.source, adapters: previous.adapters }
    : undefined;
  const previousDateIsValid = typeof previous?.generatedAt === "string"
    && !Number.isNaN(Date.parse(previous.generatedAt));
  const generatedAt = previousDateIsValid && isDeepStrictEqual(previousStable, stableDocument)
    ? previous.generatedAt
    : new Date().toISOString();
  const document = { schemaVersion: stableDocument.schemaVersion, generatedAt, source: stableDocument.source, adapters: stableDocument.adapters };
  const output = `${JSON.stringify(document, null, 2)}\n`;
  const checksum = createHash("sha256").update(output).digest("hex");
  const outputChanged = await writeIfChanged(adaptersOutputPath, output);
  const checksumChanged = await writeIfChanged(adaptersChecksumPath, `${checksum}  adapters.v1.json\n`);
  console.log(
    outputChanged || checksumChanged
      ? `Wrote dist/adapters.v1.json for ${adapters.length} adapters.`
      : `Adapter marketplace is unchanged for ${adapters.length} adapters.`,
  );
}

async function writeIfChanged(path, contents) {
  try {
    if (await readFile(path, "utf8") === contents) {
      return false;
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  const temporaryPath = `${path}.${process.pid}.tmp`;
  await writeFile(temporaryPath, contents, "utf8");
  await rename(temporaryPath, path);
  return true;
}

async function readJson(path, label) {
  let contents;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${label} at ${path}: ${formatError(error)}`);
  }
  try {
    return JSON.parse(contents);
  } catch (error) {
    throw new Error(`Could not parse ${label} at ${path}: ${formatError(error)}`);
  }
}

async function readOptionalJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function throwValidationErrors(errors) {
  if (errors.length > 0) {
    throw new Error(`list.json validation failed:\n${errors.map((error) => `- ${error}`).join("\n")}`);
  }
}

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}
