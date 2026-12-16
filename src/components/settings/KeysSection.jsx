import {
  KeyInput,
  SectionHeading,
  SectionLabel,
} from "@/components/settings/chrome";

export default function KeysSection({
  apiKey,
  onApiKeyChange,
  error,
  showKey,
  onToggleShowKey,
}) {
  return (
    <div className="space-y-6">
      <SectionHeading title="Keys" />

      <div className="space-y-3">
        <SectionLabel
          htmlFor="apiKey"
          description="Get your key at ai.hackclub.com."
        >
          HCAI API Key
        </SectionLabel>
        <KeyInput
          id="apiKey"
          type={showKey ? "text" : "password"}
          value={apiKey}
          onChange={(e) => onApiKeyChange(e.target.value)}
          placeholder="sk-hc-v1-..."
          // `off`, not a token like `new-password`: the browser must never
          // offer to save or auto-fill these API credentials, and treating
          // them as site passwords is what makes it fill one into the other.
          autoComplete="off"
          showValue={showKey}
          onToggleShow={onToggleShowKey}
          error={Boolean(error)}
        />
        {error && (
          <p className="text-xs text-red-500 font-bold pl-1 animate-hcai-fade-in-slow">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
