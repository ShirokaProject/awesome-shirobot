using System.Collections.Immutable;
using System.IO.Compression;
using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;
using System.Text.Json.Serialization;

// Read PE metadata only. Never load an assembly or extract archive paths to disk.
const long maxBytes = 100 * 1024 * 1024;
var native = new NativeAssets();
var assemblies = new List<object>();
var abi = new SortedDictionary<string, string>(StringComparer.Ordinal);
var frameworks = new SortedSet<string>(StringComparer.Ordinal);
PluginMetadata? pluginMetadata = null;

void Inspect(Stream stream, string path)
{
    using var pe = new PEReader(stream);
    if (!pe.HasMetadata) return;
    var reader = pe.GetMetadataReader();
    if (!reader.IsAssembly) return;
    var references = reader.AssemblyReferences.Select(reader.GetAssemblyReference)
        .Where(r => reader.GetString(r.Name) == "ShiroBot.SDK" || reader.GetString(r.Name).StartsWith("ShiroBot.Model.", StringComparison.Ordinal))
        .ToArray();
    if (references.Length == 0) return;
    InspectNative(() => native.ReadManifest(pe, reader));
    pluginMetadata ??= ReadPluginMetadata(reader);
    foreach (var reference in references)
    {
        var name = reader.GetString(reference.Name);
        if (abi.TryGetValue(name, out var previous) && Version.Parse(previous).Major != reference.Version.Major)
            throw new InvalidDataException($"Conflicting ABI major versions for {name}");
        if (!abi.TryGetValue(name, out previous) || Version.Parse(previous) < reference.Version)
            abi[name] = reference.Version.ToString();
    }
    string? framework = null;
    foreach (var handle in reader.GetAssemblyDefinition().GetCustomAttributes())
    {
        var attribute = reader.GetCustomAttribute(handle);
        if (attribute.Constructor.Kind != HandleKind.MemberReference) continue;
        var parent = reader.GetMemberReference((MemberReferenceHandle)attribute.Constructor).Parent;
        if (parent.Kind != HandleKind.TypeReference) continue;
        var type = reader.GetTypeReference((TypeReferenceHandle)parent);
        var name = reader.GetString(type.Namespace) + "." + reader.GetString(type.Name);
        if (name != "System.Runtime.Versioning.TargetFrameworkAttribute") continue;
        var blob = reader.GetBlobReader(attribute.Value);
        if (blob.ReadUInt16() != 1) throw new InvalidDataException("Invalid attribute prolog");
        framework = blob.ReadSerializedString();
        if (framework is not null) frameworks.Add(framework);
    }
    assemblies.Add(new { path, name = reader.GetString(reader.GetAssemblyDefinition().Name), framework });
}

void InspectPluginZip(ZipArchive zip)
{
    var folders = zip.Entries.Where(e => e.Name.Length > 0)
        .Select(e => e.FullName.Split('/')[0]).Distinct().Take(2).ToArray();
    var prefix = folders.Length == 1 && zip.Entries.Any(e => e.FullName.Contains('/')) ? folders[0] + "/" : "";
    foreach (var entry in zip.Entries)
    {
        if (native.AddBundled(entry.FullName)) continue;
        var isNative = entry.Name.Equals("native.zip", StringComparison.OrdinalIgnoreCase);
        if (!isNative && !entry.Name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)) continue;
        using var input = entry.Open();
        using var data = new MemoryStream();
        var buffer = new byte[81920];
        int count;
        while ((count = input.Read(buffer)) != 0)
        {
            if (data.Length + count > entry.Length || data.Length + count > maxBytes) throw new InvalidDataException("Invalid ZIP size");
            data.Write(buffer, 0, count);
        }
        data.Position = 0;
        if (isNative)
        {
            InspectNative(() =>
            {
                if (entry.FullName != prefix + entry.Name)
                    throw new InvalidDataException("native.zip must be next to the plugin DLL");
                using var inner = new ZipArchive(data, ZipArchiveMode.Read);
                native.ReadArchive(inner);
            });
            continue;
        }
        try { Inspect(data, entry.FullName); }
        catch (BadImageFormatException) { /* Native DLLs have no managed contract. */ }
    }
}

static void InspectNative(Action read)
{
    try { read(); }
    catch (Exception ex) { throw new NativeMetadataException(ex); }
}

try
{
    var path = args.Single();
    if (new FileInfo(path).Length > maxBytes) throw new InvalidDataException("Asset too large");
    if (Path.GetExtension(path).Equals(".zip", StringComparison.OrdinalIgnoreCase))
    {
        using var zip = ZipFile.OpenRead(path);
        if (zip.Entries.Count > 1000) throw new InvalidDataException("Too many ZIP entries");
        long total = 0;
        foreach (var entry in zip.Entries)
        {
            total = checked(total + entry.Length);
            if (total > maxBytes) throw new InvalidDataException("ZIP expanded size exceeds limit");
        }
        if (Path.GetFileName(path).Equals("native.zip", StringComparison.OrdinalIgnoreCase))
            InspectNative(() => native.ReadArchive(zip));
        else
            InspectPluginZip(zip);
    }
    else
    {
        using var input = File.OpenRead(path);
        Inspect(input, Path.GetFileName(path));
    }
    var known = assemblies.Count > 0 && abi.ContainsKey("ShiroBot.SDK") && frameworks.Count > 0;
    Console.WriteLine(JsonSerializer.Serialize(new {
        status = known ? "verified" : "unknown",
        message = known ? "Requirements read from release assembly metadata; not a runtime compatibility test." : "Missing SDK ABI or target framework metadata.",
        abi, frameworks, assemblies, native, plugin = pluginMetadata
    }, new JsonSerializerOptions { DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull }));
}
catch (Exception error)
{
    Console.Error.WriteLine(error.Message);
    Environment.ExitCode = error is NativeMetadataException ? 2 : 1;
}

static PluginMetadata? ReadPluginMetadata(MetadataReader reader)
{
    var provider = new SimpleAttributeTypeProvider();
    foreach (var handle in reader.TypeDefinitions)
    {
        var type = reader.GetTypeDefinition(handle);
        if ((type.Attributes & (TypeAttributes.Interface | TypeAttributes.Abstract)) != 0) continue;
        foreach (var attributeHandle in type.GetCustomAttributes())
        {
            var attribute = reader.GetCustomAttribute(attributeHandle);
            if (!IsBotPluginAttribute(reader, attribute)) continue;
            try
            {
                var decoded = attribute.DecodeValue(provider);
                string[]? models = null;
                bool? dependencyOnly = null;
                foreach (var arg in decoded.NamedArguments)
                {
                    if (arg.Name == "Models" && arg.Type == AttributeTypeKind.StringArray &&
                        arg.Value is ImmutableArray<CustomAttributeTypedArgument<AttributeTypeKind>> items && !items.IsDefault)
                    {
                        var parsed = new List<string>(items.Length);
                        var valid = true;
                        foreach (var item in items)
                        {
                            if (item.Value is not string raw) { valid = false; break; }
                            var trimmed = raw.Trim();
                            if (!IsValidModelName(trimmed)) { valid = false; break; }
                            if (!parsed.Contains(trimmed, StringComparer.OrdinalIgnoreCase)) parsed.Add(trimmed);
                        }
                        if (valid) models = [.. parsed];
                    }
                    else if (arg.Name == "DependencyOnly" && arg.Type == AttributeTypeKind.Boolean && arg.Value is bool flag)
                    {
                        dependencyOnly = flag;
                    }
                }
                if (models is not null || dependencyOnly is not null)
                    return new PluginMetadata(models, dependencyOnly);
            }
            catch (BadImageFormatException) { }
            catch (ArgumentException) { }
        }
    }
    return null;
}

static bool IsBotPluginAttribute(MetadataReader reader, CustomAttribute attribute)
{
    var parent = attribute.Constructor.Kind switch
    {
        HandleKind.MemberReference => reader.GetMemberReference((MemberReferenceHandle)attribute.Constructor).Parent,
        HandleKind.MethodDefinition => reader.GetMethodDefinition((MethodDefinitionHandle)attribute.Constructor).GetDeclaringType(),
        _ => default(EntityHandle)
    };
    return parent.Kind switch
    {
        HandleKind.TypeReference => Match(reader.GetTypeReference((TypeReferenceHandle)parent).Namespace,
            reader.GetTypeReference((TypeReferenceHandle)parent).Name),
        HandleKind.TypeDefinition => Match(reader.GetTypeDefinition((TypeDefinitionHandle)parent).Namespace,
            reader.GetTypeDefinition((TypeDefinitionHandle)parent).Name),
        _ => false
    };

    bool Match(StringHandle ns, StringHandle name) =>
        reader.StringComparer.Equals(name, "BotPluginAttribute") &&
        reader.StringComparer.Equals(ns, "ShiroBot.SDK.Core");
}

static bool IsValidModelName(string value)
{
    if (value.Length == 0 || !char.IsAsciiLetter(value[0])) return false;
    for (var i = 1; i < value.Length; i++)
    {
        var ch = value[i];
        if (!char.IsAsciiLetterOrDigit(ch) && ch is not ('_' or '-')) return false;
    }
    return true;
}

internal enum AttributeTypeKind { Other, Boolean, String, StringArray, SystemType, Enum }

internal sealed class SimpleAttributeTypeProvider : ICustomAttributeTypeProvider<AttributeTypeKind>
{
    public AttributeTypeKind GetPrimitiveType(PrimitiveTypeCode typeCode) => typeCode switch
    {
        PrimitiveTypeCode.Boolean => AttributeTypeKind.Boolean,
        PrimitiveTypeCode.String => AttributeTypeKind.String,
        _ => AttributeTypeKind.Other
    };
    public AttributeTypeKind GetSystemType() => AttributeTypeKind.SystemType;
    public bool IsSystemType(AttributeTypeKind type) => type == AttributeTypeKind.SystemType;
    public AttributeTypeKind GetSZArrayType(AttributeTypeKind elementType) =>
        elementType == AttributeTypeKind.String ? AttributeTypeKind.StringArray : AttributeTypeKind.Other;
    public AttributeTypeKind GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte rawTypeKind) => AttributeTypeKind.Enum;
    public AttributeTypeKind GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte rawTypeKind) => AttributeTypeKind.Enum;
    public AttributeTypeKind GetTypeFromSerializedName(string name) =>
        name.StartsWith("System.Type", StringComparison.Ordinal) ? AttributeTypeKind.SystemType : AttributeTypeKind.Enum;
    public PrimitiveTypeCode GetUnderlyingEnumType(AttributeTypeKind type) => PrimitiveTypeCode.Int32;
}

internal sealed record PluginMetadata(
    [property: JsonPropertyName("models")] string[]? Models,
    [property: JsonPropertyName("dependencyOnly")] bool? DependencyOnly);

internal sealed class NativeMetadataException(Exception inner) : Exception("Invalid native metadata: " + inner.Message, inner);
