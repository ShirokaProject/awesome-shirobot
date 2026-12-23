using System.IO.Compression;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

// Inventory only. Never load the plugin or follow a NuGet source from its manifest.
internal sealed class NativeAssets
{
    [JsonPropertyName("nuget")]
    public SortedDictionary<string, SortedSet<string>> NuGet { get; } = new(StringComparer.OrdinalIgnoreCase);
    [JsonPropertyName("bundled")]
    public SortedSet<string> Bundled { get; } = new(StringComparer.OrdinalIgnoreCase);
    [JsonPropertyName("archive")]
    public SortedSet<string> Archive { get; } = new(StringComparer.OrdinalIgnoreCase);

    public void ReadManifest(PEReader pe, MetadataReader metadata)
    {
        foreach (var handle in metadata.ManifestResources)
        {
            var resource = metadata.GetManifestResource(handle);
            if (!resource.Implementation.IsNil ||
                metadata.GetString(resource.Name) != "ShiroBot.PluginRuntimeManifest.json") continue;
            var section = pe.GetSectionData(pe.PEHeaders.CorHeader!.ResourcesDirectory.RelativeVirtualAddress);
            var offset = checked((int)resource.Offset);
            var reader = section.GetReader(offset, section.Length - offset);
            var length = reader.ReadInt32();
            if (length <= 0 || length > reader.RemainingBytes || length > 4 * 1024 * 1024)
                throw new InvalidDataException("Invalid native manifest size");
            using var document = JsonDocument.Parse(reader.ReadBytes(length));
            if (document.RootElement.GetProperty("schemaVersion").GetInt32() != 1)
                throw new InvalidDataException("Unsupported native manifest version");
            foreach (var package in document.RootElement.GetProperty("packages").EnumerateArray())
            {
                var name = package.GetProperty("id").GetString()!;
                if (!NuGet.TryGetValue(name, out var rids))
                    NuGet[name] = rids = new(StringComparer.OrdinalIgnoreCase);
                foreach (var asset in package.GetProperty("assets").EnumerateArray())
                    rids.Add(asset.GetProperty("rid").GetString()!);
            }
        }
    }

    public bool AddBundled(string path)
    {
        var parts = path.Split('/');
        if (parts.Length is not (4 or 5) || parts[^4] != "runtimes" || parts[^2] != "native" ||
            !IsLibrary(parts[^1])) return false;
        Bundled.Add(parts[^3]);
        return true;
    }

    public void ReadArchive(ZipArchive zip)
    {
        if (Archive.Count != 0 || zip.Entries.Count > 1000)
            throw new InvalidDataException("Duplicate or excessive native archive");
        var files = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        foreach (var entry in zip.Entries)
        {
            total = checked(total + entry.Length);
            var parts = entry.FullName.Split('/');
            if (total > 100 * 1024 * 1024 || parts.Any(p => p is "." or ".." || p.Contains('\\') || p.Contains(':')) ||
                entry.FullName.StartsWith('/')) throw new InvalidDataException("Unsafe native archive entry");
            if (entry.Name.Length == 0) continue;
            var rid = parts switch
            {
                [var id, _] => id,
                ["runtimes", var id, "native", _] => id,
                _ => throw new InvalidDataException("Missing native RID directory")
            };
            if (!Regex.IsMatch(rid, @"^[a-z0-9][a-z0-9.-]*\z") || !IsLibrary(entry.Name) ||
                !files.Add(rid + "/" + entry.Name)) throw new InvalidDataException("Invalid native file");
            Archive.Add(rid);
        }
        if (Archive.Count == 0) throw new InvalidDataException("Empty native archive");
    }

    private static bool IsLibrary(string name) =>
        Regex.IsMatch(name, @"^[-a-zA-Z0-9_+.]+\.(dll|dylib|so(\.\d+)*)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
}
