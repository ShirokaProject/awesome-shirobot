#if LEGACY_API
[assembly: ShiroBot.SDK.Core.ShiroBotApiCompatibility("invalid-ignored", "invalid-ignored")]
#endif
#if GENERAL_PLUGIN
[ShiroBot.SDK.Core.BotPlugin("demo", Category = ShiroBot.SDK.Core.PluginCategory.Utility, Models = [])]
#elif MODEL_PLUGIN
[ShiroBot.SDK.Core.BotPlugin("demo", Category = ShiroBot.SDK.Core.PluginCategory.Utility, Models = ["QQ", "Telegram", "qq"])]
#elif DEPENDENCY_PLUGIN
[ShiroBot.SDK.Core.BotPlugin("demo", DependencyOnly = true)]
#endif
public class Plugin
{
    public static System.Type Contract => typeof(ShiroBot.SDK.Core.ShiroBotApiCompatibilityAttribute);
    [System.Runtime.CompilerServices.ModuleInitializer]
    public static void Initialize() => throw new System.Exception("Plugin code must never execute during inspection");
}
