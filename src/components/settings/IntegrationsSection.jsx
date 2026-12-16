import {
  KeyInput,
  SectionHeading,
  SectionLabel,
  SegmentedChoice,
} from "@/components/settings/chrome";
import { SEARCH_PROVIDERS } from "@/lib/search-providers";

const SEARCH_PROVIDER_OPTIONS = SEARCH_PROVIDERS.map((provider) => ({
  value: provider.id,
  label: provider.label,
  description: provider.description,
}));

/**
 * Keys and services the app calls on the user's behalf. The E2B key lives here
 * rather than under Keys because it unlocks an integration (the cloud sandbox),
 * and the search preference sits next to it for the same reason: both decide
 * which third party answers.
 */
export default function IntegrationsSection({
  e2bApiKey,
  onE2bApiKeyChange,
  showE2bKey,
  onToggleShowE2bKey,
  searchProvider = "mcp",
  onSearchProviderChange,
}) {
  return (
    <div className="space-y-6">
      <SectionHeading
        title="Integrations"
        description="Connect the services this app calls for you."
      />

      <div className="space-y-3">
        <SectionLabel
          htmlFor="e2bApiKey"
          description="Create one at e2b.dev. Required for Agent Mode; it is saved when you press Save and Connect."
        >
          E2B API Key
        </SectionLabel>
        <KeyInput
          id="e2bApiKey"
          type={showE2bKey ? "text" : "password"}
          value={e2bApiKey}
          onChange={(e) => onE2bApiKeyChange(e.target.value)}
          placeholder="e2b_..."
          // Same reasoning as the HCAI key: these are credentials, not site
          // passwords, so they must not be offered for autofill.
          autoComplete="off"
          label="E2B API key"
          showValue={showE2bKey}
          onToggleShow={onToggleShowE2bKey}
        />
      </div>

      <SegmentedChoice
        name="search-provider"
        label="Web Search"
        description="Which Exa backend answers the model's searches and the /search deep link."
        options={SEARCH_PROVIDER_OPTIONS}
        value={searchProvider}
        onChange={onSearchProviderChange}
      />
    </div>
  );
}
