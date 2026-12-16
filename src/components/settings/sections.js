import { Brain, Cloud, Key, Palette, Plug } from "lucide-react";

export const SECTIONS = [
  {
    id: "keys",
    label: "Keys",
    description: "HCAI API key",
    icon: Key,
  },
  {
    id: "integrations",
    label: "Integrations",
    description: "E2B & web search",
    icon: Plug,
  },
  {
    id: "sandbox",
    label: "Sandbox",
    description: "Cloud Sandbox & E2B",
    icon: Cloud,
  },
  {
    id: "models",
    label: "Models",
    description: "Defaults, providers & limits",
    icon: Brain,
  },
  {
    id: "appearance",
    label: "Appearance",
    description: "Theme & display options",
    icon: Palette,
  },
];
