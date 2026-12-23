namespace ShiroBot.SDK.Core;
[System.AttributeUsage(System.AttributeTargets.Assembly)]
public sealed class ShiroBotApiCompatibilityAttribute(string minimumVersion, string maximumVersion) : System.Attribute
{
    public string MinimumVersion { get; } = minimumVersion;
    public string MaximumVersion { get; } = maximumVersion;
}

public enum PluginCategory { Other, Utility }

[System.AttributeUsage(System.AttributeTargets.Class, Inherited = false)]
public sealed class BotPluginAttribute(string id) : System.Attribute
{
    public string Id { get; } = id;
    public PluginCategory Category { get; init; } = PluginCategory.Other;
    public string[]? Models { get; init; }
    public bool DependencyOnly { get; init; }
}
