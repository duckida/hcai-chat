"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import ArtifactGallery from "@/components/chat/ArtifactGallery";
import ArtifactPanel from "@/components/chat/ArtifactPanel";
import ChatInput from "@/components/chat/ChatInput";
import ChatLayout from "@/components/chat/ChatLayout";
import MessageList from "@/components/chat/MessageList";
import { Button } from "@/components/primitives/button";
import { Dialog, DialogFooter } from "@/components/primitives/dialog";
import SettingsModal from "@/components/settings/SettingsModal";
import { useChatTurn } from "@/hooks/use-chat-turn";
import { useIsDesktop } from "@/hooks/use-media-query";
import { getStoredApiKey, getStoredE2bApiKey } from "@/lib/api-client";
import {
  extractHtmlArtifacts,
  getArtifactTitle,
  renameArtifact,
  updateArtifactAt,
} from "@/lib/artifacts";
import { getMessageText } from "@/lib/messages";
import { getModelPricingMap, isModelFree } from "@/lib/model-pricing";
import { resolveModelReasoning } from "@/lib/thinking";
import { useConversations } from "@/stores/conversations";
import { loadModels, useModels } from "@/stores/models";
import { hydrateSettings, setSetting, useSettings } from "@/stores/settings";

export default function ChatApp({
  initialQuery = null,
  initialSearchEnabled = false,
  forceNewChat = false,
} = {}) {
  const settings = useSettings();

  useEffect(() => {
    hydrateSettings();
    loadModels();
  }, []);

  const isDesktop = useIsDesktop();

  const conversations = useConversations();

  const toolsSupported = useModels(
    (s) => s.toolsSupported[settings.selectedModel] ?? true,
  );
  const modelReasoning = useModels((s) =>
    // Catalog entry first, but the free router's mandatory reasoning is known
    // without the catalog: resolving here keeps the request right even when
    // the catalog has not loaded.
    resolveModelReasoning(
      settings.selectedModel,
      s.reasoningByModel[settings.selectedModel],
    ),
  );

  const stream = useChatTurn({
    selectedModel: settings.selectedModel,
    titleGenerationModel: settings.titleGenerationModel,
    openRouterProviders: settings.openRouterProviders,
    thinkingLevel: settings.thinkingLevel,
    modelReasoning,
    artifactsEnabled: settings.artifactsEnabled,
    inlineViewFrequency: settings.inlineViewFrequency,
    inlineViewFormat: settings.inlineViewFormat,
    webSearchEnabled: settings.webSearchEnabled,
    searchProvider: settings.searchProvider,
    agentModeEnabled: settings.agentModeEnabled,
    maxTokens: settings.maxTokens,
    toolsSupported,
  });

  const [artifactFullscreen, setArtifactFullscreen] = useState(false);
  const [isApiKeyModalOpen, setIsApiKeyModalOpen] = useState(false);
  const [isBalanceModalOpen, setIsBalanceModalOpen] = useState(false);
  const [hasE2bKey, setHasE2bKey] = useState(false);
  const [isArtifactGalleryOpen, setIsArtifactGalleryOpen] = useState(false);
  const [selectedGalleryArtifact, setSelectedGalleryArtifact] = useState(null);
  const [selectedArtifactKey, setSelectedArtifactKey] = useState(null);

  // Whether the panel has been dismissed on this visit to the conversation on
  // screen. Deliberately not stored on the conversation: returning to a chat
  // that owns an artifact should reopen it, which is the whole reason it is
  // forgotten rather than remembered.
  const [panelDismissed, setPanelDismissed] = useState(false);

  const initialSearchEnabledRef = useRef(initialSearchEnabled);
  const hasClaimedRef = useRef(false);
  const hasAutoSentRef = useRef(false);
  const hadStreamingArtifactRef = useRef(false);
  // Flips one render *after* the claim effect has run, so the send is
  // scheduled into the render that follows the claim instead of its tick.
  const [chatClaimed, setChatClaimed] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    const conv = conversations.conversations.find(
      (c) => c.id === conversations.activeConversation,
    );
    stream.resetForConversation(conv ?? null);
    setPanelDismissed(false);
    setPanelTab("artifact");
    // activeConversation is the real dependency; conversations.find returns a
    // stable reference for the same id, so listing it would re-run on every
    // messages patch.
  }, [conversations.activeConversation]);

  const handleToggleArtifactPanel = useCallback(() => {
    setPanelDismissed((prev) => !prev);
  }, []);

  // Models that cannot call tools must not advertise tool-backed features.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    if (!toolsSupported) {
      if (settings.webSearchEnabled) setSetting("webSearchEnabled", false);
      if (settings.agentModeEnabled) setSetting("agentModeEnabled", false);
    }
  }, [toolsSupported]);

  // Prompt for an API key on first run.
  useEffect(() => {
    setHasE2bKey(!!getStoredE2bApiKey());
    if (!getStoredApiKey()) setIsApiKeyModalOpen(true);
  }, []);

  // Offer the free fallback model when the proxy reports a negative balance.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [balanceResponse, pricingMap] = await Promise.all([
          fetch("/api/balance"),
          getModelPricingMap(),
        ]);
        if (!balanceResponse.ok || cancelled) return;
        const data = await balanceResponse.json();
        if (cancelled) return;
        if (isModelFree(pricingMap[settings.selectedModel])) {
          setIsBalanceModalOpen(false);
          return;
        }
        if (
          typeof data?.balanceRemaining === "number" &&
          data.balanceRemaining < 0
        ) {
          setIsBalanceModalOpen(true);
        }
      } catch {}
    })();
    return () => {
      cancelled = true;
    };
  }, [settings.selectedModel]);

  // Artifacts the committed thread owns. Never gated on the artifacts toggle:
  // a chat that already produced one keeps it, so switching artifacts off for
  // the next chat cannot blank the panel when you come back to this one. The
  // text goes through getMessageText because content parts are stored, and
  // extractHtmlArtifacts only reads strings.
  const galleryArtifacts = useMemo(() => {
    const entries = [];
    for (const conversation of conversations.conversations) {
      let latestArtifact = null;
      for (const [messageIndex, msg] of (
        conversation.messages || []
      ).entries()) {
        if (msg.role !== "assistant") continue;
        const artifacts = extractHtmlArtifacts(
          getMessageText(msg.content),
        ).artifacts;
        artifacts.forEach((html, artifactIndex) => {
          latestArtifact = {
            key: `${conversation.id}:${messageIndex}:${artifactIndex}`,
            conversationId: conversation.id,
            messageIndex,
            artifactIndex,
            html,
            title: getArtifactTitle(html),
            conversationTitle: conversation.title,
          };
        });
      }
      if (latestArtifact) entries.push(latestArtifact);
    }
    return entries;
  }, [conversations.conversations]);

  const activeArtifactEntries = galleryArtifacts.filter(
    (artifact) => artifact.conversationId === conversations.activeConversation,
  );
  const messageArtifacts = activeArtifactEntries.map(
    (artifact) => artifact.html,
  );
  const selectedArtifactIndex = activeArtifactEntries.findIndex(
    (artifact) => artifact.key === selectedArtifactKey,
  );

  const openArtifact = useCallback(
    (artifact) => {
      conversations.selectConversation(artifact.conversationId);
      setSelectedArtifactKey(artifact.key);
      setSelectedGalleryArtifact(null);
      setPanelDismissed(false);
      setPanelTab("artifact");
      setIsArtifactGalleryOpen(false);
    },
    [conversations],
  );

  const updateArtifact = useCallback(
    (artifact, update) => {
      const conversation = conversations.conversations.find(
        (item) => item.id === artifact.conversationId,
      );
      const message = conversation?.messages?.[artifact.messageIndex];
      if (!message) return;
      const content = message.content;
      let nextContent = content;
      if (typeof content === "string") {
        nextContent = updateArtifactAt(content, artifact.artifactIndex, update);
      } else if (Array.isArray(content)) {
        let precedingArtifacts = 0;
        nextContent = content.map((part) => {
          if (part.type !== "text") return part;
          const count = extractHtmlArtifacts(part.text).artifacts.length;
          const targetIndex = artifact.artifactIndex - precedingArtifacts;
          precedingArtifacts += count;
          if (targetIndex < 0 || targetIndex >= count) return part;
          return {
            ...part,
            text: updateArtifactAt(part.text, targetIndex, update),
          };
        });
      }
      const messages = conversation.messages.map((item, index) =>
        index === artifact.messageIndex
          ? { ...item, content: nextContent }
          : item,
      );
      conversations.patchConversation(artifact.conversationId, { messages });
    },
    [conversations],
  );

  const renameGalleryArtifact = useCallback(
    (artifact, title) =>
      updateArtifact(artifact, (html) => renameArtifact(html, title)),
    [updateArtifact],
  );

  const deleteGalleryArtifact = useCallback(
    (artifact) => updateArtifact(artifact, () => null),
    [updateArtifact],
  );

  // The toggle still governs whether a thread *produces* artifacts: with it off,
  // a fresh chat streams nothing into the panel and HTML lands as plain chat
  // text. Once this conversation owns an artifact it streams them too, so a new
  // one does not appear only after the message commits.
  const streamArtifacts =
    settings.artifactsEnabled || messageArtifacts.length > 0;

  const { streamingArtifact } = useMemo(() => {
    if (!streamArtifacts || !stream.streamingContent)
      return { streamingArtifact: null };
    return extractHtmlArtifacts(stream.streamingContent);
  }, [stream.streamingContent, streamArtifacts]);

  // Every command this conversation ran, as one transcript: the runs already
  // persisted on committed messages, plus the live ones — but only while their
  // turn is still running, because the same runs are committed to the message
  // the moment it finishes, and showing both would double every line. The
  // conversation gate matches the thread's: a stream running for some other
  // chat is not content of this one.
  const sandboxRuns = useMemo(() => {
    const runs = [];
    for (const msg of conversations.messages) {
      if (msg.role !== "assistant" || !Array.isArray(msg.sandboxResults))
        continue;
      for (const result of msg.sandboxResults) {
        runs.push({
          key: `persisted-${runs.length}`,
          tool: result.tool,
          code: result.code || result.command || "",
          stdout: result.stdout || "",
          stderr: result.stderr || "",
          exitCode: result.exitCode ?? null,
          status: "complete",
        });
      }
    }
    const liveIsMine =
      stream.isLoading &&
      stream.streamingConversationId === conversations.activeConversation;
    if (liveIsMine) {
      for (const tool of stream.streamingSandboxTools) {
        runs.push({
          key: `live-${tool.index}`,
          tool: tool.tool,
          code: tool.code || "",
          stdout: tool.stdout || "",
          stderr: tool.stderr || "",
          exitCode: tool.exitCode ?? null,
          status: tool.status,
        });
      }
    }
    return runs;
  }, [
    conversations.messages,
    conversations.activeConversation,
    stream.isLoading,
    stream.streamingConversationId,
    stream.streamingSandboxTools,
  ]);

  // Open whenever there is something to show and the user has not dismissed it
  // on this visit. All three branches of the content guard are needed: artifacts
  // that exist, a fence still arriving, and commands that ran. Availability is
  // kept separate from the open decision because the Header needs to know
  // whether there is anything to *reopen* — a closed panel with nothing behind
  // it must not advertise a button that cannot do anything.
  const panelAvailable =
    messageArtifacts.length > 0 ||
    !!streamingArtifact ||
    sandboxRuns.length > 0;
  const panelOpen = !panelDismissed && panelAvailable;

  // Which half of the panel is showing. A preference, not a fact: it resets
  // per conversation to the artifact (the historical behavior), and the panel
  // falls back on its own when the requested side has nothing to show.
  const [panelTab, setPanelTab] = useState("artifact");

  // An arriving artifact reopens a panel that was closed before the answer
  // finished — otherwise the user closes it once mid-turn and never sees the
  // thing the turn was for. The first command of a turn does the same, and
  // brings its own side of the panel with it: a run you can watch is the whole
  // point of agent mode. A streaming artifact wins the switch, so a panel
  // that is actively generating is not yanked away mid-fence.
  useEffect(() => {
    if (streamingArtifact && !hadStreamingArtifactRef.current) {
      setPanelDismissed(false);
    }
    hadStreamingArtifactRef.current = !!streamingArtifact;
  }, [streamingArtifact]);

  const liveRunCount =
    stream.isLoading &&
    stream.streamingConversationId === conversations.activeConversation
      ? stream.streamingSandboxTools.length
      : 0;
  const hadLiveRunRef = useRef(false);
  useEffect(() => {
    if (liveRunCount > 0 && !hadLiveRunRef.current) {
      setPanelDismissed(false);
      if (!streamingArtifact) setPanelTab("sandbox");
    }
    hadLiveRunRef.current = liveRunCount > 0;
  }, [liveRunCount, streamingArtifact]);

  // Derive total cost from persisted messages
  const totalCost = useMemo(() => {
    let total = 0;
    for (const msg of conversations.messages) {
      if (msg.role === "assistant" && msg.metrics?.cost) {
        total += msg.metrics.cost;
      }
    }
    return total;
  }, [conversations.messages]);

  const handleNewChat = useCallback(() => {
    // No override: a fresh chat has no artifacts, so the panel derives closed
    // with nothing to open onto. Carrying the toggle over would leave the third
    // grid track paid for a panel that renders nothing.
    conversations.newConversation();
    setIsArtifactGalleryOpen(false);
    setSelectedGalleryArtifact(null);
    setArtifactFullscreen(false);
  }, [conversations]);

  const handleModelChange = useCallback(
    (model) => {
      setSetting("selectedModel", model);
      conversations.setConversationModel(model);
    },
    [conversations],
  );

  // /search opens a chat of its own — with a query to send, or just to start
  // from a clean thread. The claim waits for hydration: a conversation created
  // before IndexedDB resolves is overwritten by the restore, which puts the
  // thread back on the user's last chat and leaves the send aimed at a
  // conversation nobody is looking at. A fixed delay was the old answer to
  // this and only won the race when the disk was quick.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    if (!conversations.hydrated || hasClaimedRef.current) return;
    if (!forceNewChat && !initialQuery) return;
    hasClaimedRef.current = true;
    handleNewChat();
    setChatClaimed(true);
  }, [conversations.hydrated, forceNewChat, initialQuery]);

  // The send runs one render after the claim. Claiming changes
  // activeConversation, and the effect that resets the turn for a newly
  // activated chat is declared far above this one — so in the render the
  // claim triggers, that reset runs first and the send's beginTurn survives
  // it, instead of being wiped the tick it started.
  // Intentionally depends only on the claim (stream.send identity changes
  // with model/tools state; it must not re-fire on every switch).
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  useEffect(() => {
    if (!chatClaimed || !initialQuery || hasAutoSentRef.current) return;
    hasAutoSentRef.current = true;
    if (initialSearchEnabledRef.current) {
      setSetting("webSearchEnabled", true);
    }
    // ?search=true has to reach *this* request: setSetting writes the store,
    // but the send below was built from the previous render and would read
    // the old toggle, so it is demanded explicitly. Without the flag nothing
    // is forced — the stored toggle decides, exactly as it does for a message
    // the user typed.
    stream.send(
      initialQuery,
      [],
      initialSearchEnabledRef.current ? { webSearch: true } : {},
    );
  }, [chatClaimed, initialQuery]);

  return (
    <>
      <ChatLayout
        onNewChat={handleNewChat}
        conversations={conversations.conversations}
        activeConversation={conversations.activeConversation}
        onSelectConversation={(conversationId) => {
          conversations.selectConversation(conversationId);
          setIsArtifactGalleryOpen(false);
          setSelectedGalleryArtifact(null);
        }}
        onDeleteConversation={conversations.deleteConversation}
        onRenameConversation={conversations.renameConversation}
        selectedModel={settings.selectedModel}
        onModelChange={handleModelChange}
        thinkingLevel={settings.thinkingLevel}
        onThinkingLevelChange={(v) => setSetting("thinkingLevel", v)}
        artifactsEnabled={settings.artifactsEnabled}
        onArtifactsChange={(v) => setSetting("artifactsEnabled", v)}
        webSearchEnabled={settings.webSearchEnabled}
        onWebSearchChange={(v) => setSetting("webSearchEnabled", v)}
        agentModeEnabled={settings.agentModeEnabled}
        onAgentModeChange={(v) => setSetting("agentModeEnabled", v)}
        onApiKeyClick={() => setIsApiKeyModalOpen(true)}
        onSettingsClick={() => setIsApiKeyModalOpen(true)}
        onArtifactGalleryClick={() => setIsArtifactGalleryOpen(true)}
        artifactGalleryOpen={isArtifactGalleryOpen}
        hasE2bKey={hasE2bKey}
        artifactFullscreen={artifactFullscreen}
        panelOpen={panelOpen}
        panelAvailable={panelAvailable}
        onTogglePanel={handleToggleArtifactPanel}
        isDesktop={isDesktop}
        contextUsage={stream.contextUsage}
        toolsSupported={toolsSupported}
        totalCost={totalCost}
        // A function, not an element: the row owns the panel's width and hands
        // it down, so the panel has to be built where that width is known.
        rightPanel={(panel) => (
          <ArtifactPanel
            artifacts={messageArtifacts}
            selectedArtifactIndex={
              selectedArtifactIndex >= 0 ? selectedArtifactIndex : undefined
            }
            streamingArtifact={streamingArtifact}
            sandboxRuns={sandboxRuns}
            tab={panelTab}
            onTabChange={setPanelTab}
            isOpen={panelOpen}
            onToggle={handleToggleArtifactPanel}
            fullscreen={artifactFullscreen}
            onFullscreenToggle={() => setArtifactFullscreen((prev) => !prev)}
            width={panel.width}
            isResizing={panel.isResizing}
            onWidthChange={panel.onWidthChange}
            onResizingChange={panel.onResizingChange}
          />
        )}
        // A function, not an element: the row owns the sidebar state and
        // hands it down, so the gallery header can host the sidebar toggle.
        artifactGallery={({ sidebarOpen, onToggleSidebar, mobileNav }) => (
          <ArtifactGallery
            artifacts={galleryArtifacts}
            open={isArtifactGalleryOpen}
            selectedArtifact={selectedGalleryArtifact}
            onSelectedArtifactChange={setSelectedGalleryArtifact}
            onOpenArtifact={openArtifact}
            onRenameArtifact={renameGalleryArtifact}
            onDeleteArtifact={deleteGalleryArtifact}
            sidebarOpen={sidebarOpen}
            onToggleSidebar={onToggleSidebar}
            mobileNav={mobileNav}
          />
        )}
      >
        <div className="flex flex-col h-full bg-background relative min-h-0 min-w-0">
          <MessageList
            messages={conversations.messages}
            activeConversation={conversations.activeConversation}
          />
          <ChatInput onSend={stream.send} isLoading={stream.isLoading} />
        </div>
      </ChatLayout>

      <SettingsModal
        isOpen={isApiKeyModalOpen}
        onClose={() => setIsApiKeyModalOpen(false)}
        onSave={() => {
          setHasE2bKey(!!getStoredE2bApiKey());
          toast.success("Settings updated");
        }}
        selectedModel={settings.selectedModel}
        onSelectedModelChange={(v) => setSetting("selectedModel", v)}
        titleGenerationModel={settings.titleGenerationModel}
        onTitleGenerationModelChange={(v) =>
          setSetting("titleGenerationModel", v)
        }
        inlineViewModel={settings.inlineViewModel}
        onInlineViewModelChange={(v) => setSetting("inlineViewModel", v)}
        openRouterProviders={settings.openRouterProviders}
        onOpenRouterProvidersChange={(v) =>
          setSetting("openRouterProviders", v)
        }
        theme={settings.theme}
        onThemeChange={(v) => setSetting("theme", v)}
        googleFont={settings.googleFont}
        onGoogleFontChange={(v) => setSetting("googleFont", v)}
        accentColor={settings.accentColor}
        onAccentColorChange={(v) => setSetting("accentColor", v)}
        showThinking={settings.showThinking}
        onShowThinkingChange={(v) => setSetting("showThinking", v)}
        showMetrics={settings.showMetrics}
        onShowMetricsChange={(v) => setSetting("showMetrics", v)}
        inlineViewFrequency={settings.inlineViewFrequency}
        onInlineViewFrequencyChange={(v) =>
          setSetting("inlineViewFrequency", v)
        }
        inlineViewFormat={settings.inlineViewFormat}
        onInlineViewFormatChange={(v) => setSetting("inlineViewFormat", v)}
        animationsEnabled={settings.animationsEnabled}
        onAnimationsEnabledChange={(v) => setSetting("animationsEnabled", v)}
        searchProvider={settings.searchProvider}
        onSearchProviderChange={(v) => setSetting("searchProvider", v)}
        maxTokens={settings.maxTokens}
        onMaxTokensChange={(v) => setSetting("maxTokens", v)}
      />
      <Dialog
        open={isBalanceModalOpen}
        onOpenChange={setIsBalanceModalOpen}
        title="Hack Club AI is out of balance"
        description="Hack Club AI is currently out of balance. Until then, you can use openrouter/free which routes to an available free model automatically."
        showCloseButton={false}
      >
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => setIsBalanceModalOpen(false)}
          >
            Skip
          </Button>
          <Button
            onClick={() => {
              handleModelChange("openrouter/free");
              setIsBalanceModalOpen(false);
            }}
          >
            Use it
          </Button>
        </DialogFooter>
      </Dialog>
      <Toaster position="top-center" richColors />
    </>
  );
}
