import { useEffect, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react';
import type {
  OllamaConfigResponse,
  ProviderName,
  ProviderStatusResponse,
  ProviderTestResponse,
  SessionRecord,
} from '../types';
import { safeJsonPretty } from '../lib/security';

interface ProviderPanelProps {
  providerStatus: ProviderStatusResponse | null;
  ollamaConfig: OllamaConfigResponse | null;
  geminiModels: string[];
  ollamaModels: string[];
  geminiModelsError: string | null;
  ollamaModelsError: string | null;
  activeSession: SessionRecord | null;
  geminiTestResult: ProviderTestResponse | null;
  ollamaTestResult: ProviderTestResponse | null;
  busyAction: string | null;
  onRefreshGeminiModels: () => Promise<void>;
  onRefreshOllamaModels: (endpoint?: string) => Promise<void>;
  onSaveOllamaEndpoint: (endpoint: string | null) => Promise<void>;
  onTestGemini: (model: string) => Promise<void>;
  onTestOllama: (model: string, endpoint?: string) => Promise<void>;
  onApplyToSession: (input: { provider: ProviderName; model: string; ollamaEndpoint?: string | null }) => Promise<void>;
}

export function ProviderPanel({
  providerStatus,
  ollamaConfig,
  geminiModels,
  ollamaModels,
  geminiModelsError,
  ollamaModelsError,
  activeSession,
  geminiTestResult,
  ollamaTestResult,
  busyAction,
  onRefreshGeminiModels,
  onRefreshOllamaModels,
  onSaveOllamaEndpoint,
  onTestGemini,
  onTestOllama,
  onApplyToSession,
}: ProviderPanelProps) {
  const defaultGeminiModel = providerStatus?.gemini.defaultModel || 'gemini-2.5-flash';
  const [selectedProvider, setSelectedProvider] = useState<ProviderName>(
    activeSession?.provider === 'ollama' ? 'ollama' : 'gemini'
  );
  const [geminiModel, setGeminiModel] = useState<string>(
    activeSession?.provider === 'gemini' ? activeSession.model : defaultGeminiModel
  );
  const [ollamaModel, setOllamaModel] = useState<string>(
    activeSession?.provider === 'ollama' ? activeSession.model : ''
  );
  const [endpointInput, setEndpointInput] = useState<string>(ollamaConfig?.endpoint || 'http://localhost:11434');
  const [rawOpen, setRawOpen] = useState(false);

  useEffect(() => {
    if (ollamaConfig?.endpoint) {
      setEndpointInput(ollamaConfig.endpoint);
    }
  }, [ollamaConfig?.endpoint]);

  useEffect(() => {
    if (activeSession) {
      setSelectedProvider(activeSession.provider === 'ollama' ? 'ollama' : 'gemini');
      if (activeSession.provider === 'gemini') {
        setGeminiModel(activeSession.model);
      } else if (activeSession.provider === 'ollama') {
        setOllamaModel(activeSession.model);
        if (activeSession.ollama_endpoint) {
          setEndpointInput(activeSession.ollama_endpoint);
        }
      }
    }
  }, [activeSession?.id, activeSession?.provider, activeSession?.model, activeSession?.ollama_endpoint]);

  useEffect(() => {
    if (!ollamaModel && ollamaModels.length > 0) {
      setOllamaModel(ollamaModels[0]);
    }
  }, [ollamaModels, ollamaModel]);

  const activeTest = selectedProvider === 'ollama' ? ollamaTestResult : geminiTestResult;
  const geminiConfigured = Boolean(providerStatus?.gemini.configured);
  const isGeminiActive = Boolean(
    activeSession && activeSession.provider === 'gemini' && activeSession.model === geminiModel.trim()
  );
  const isOllamaActive = Boolean(
    activeSession && activeSession.provider === 'ollama' && activeSession.model === ollamaModel.trim()
  );

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <section className="border border-slate-800 bg-[#0e141f] rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Gemini</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Server API key:{' '}
                <span className={geminiConfigured ? 'text-emerald-400 font-medium' : 'text-amber-300 font-medium'}>
                  {providerStatus ? (geminiConfigured ? 'Configured on server' : 'Not configured on server') : 'Checking...'}
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={onRefreshGeminiModels}
              disabled={!geminiConfigured || busyAction === 'gemini-models'}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-45 text-xs text-slate-200 px-2.5 py-1.5 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {busyAction === 'gemini-models' ? 'Loading...' : 'Load models'}
            </button>
          </div>

          <p className="text-xs text-slate-400 leading-relaxed">
            The Gemini API key stays strictly on the server via the{' '}
            <code className="font-mono text-slate-300">GEMINI_API_KEY</code> environment variable. This interface never
            asks for or stores it.
          </p>

          <div>
            <label htmlFor="gemini-model-select" className="block text-xs text-slate-300 mb-1.5">
              Gemini model
            </label>
            {geminiModels.length > 0 ? (
              <select
                id="gemini-model-select"
                value={geminiModel}
                onChange={(e) => setGeminiModel(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                {!geminiModels.includes(geminiModel) && (
                  <option value={geminiModel}>{geminiModel}</option>
                )}
                {geminiModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="gemini-model-select"
                type="text"
                value={geminiModel}
                onChange={(e) => setGeminiModel(e.target.value)}
                placeholder={defaultGeminiModel}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
            )}
            {geminiModelsError && (
              <p className="text-xs text-rose-300 mt-1.5 whitespace-pre-wrap break-words">{geminiModelsError}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!geminiConfigured || busyAction === 'test-gemini'}
              onClick={() => {
                setSelectedProvider('gemini');
                void onTestGemini(geminiModel.trim() || defaultGeminiModel);
              }}
              className="rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-45 text-xs font-medium text-slate-100 px-3.5 py-2 whitespace-nowrap shrink-0"
            >
              {busyAction === 'test-gemini' ? 'Testing...' : 'Test Gemini'}
            </button>
            {activeSession && (
              <button
                type="button"
                disabled={busyAction === 'apply-provider' || !geminiModel.trim() || isGeminiActive}
                onClick={() => onApplyToSession({ provider: 'gemini', model: geminiModel.trim() })}
                className={
                  isGeminiActive
                    ? 'rounded-md border border-slate-700 bg-slate-900 text-slate-400 text-xs font-medium px-3.5 py-2 whitespace-nowrap shrink-0'
                    : 'rounded-md bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-xs font-semibold px-3.5 py-2 whitespace-nowrap shrink-0'
                }
              >
                {isGeminiActive ? 'Active in session' : 'Use Gemini in session'}
              </button>
            )}
          </div>

          {geminiTestResult && (
            <div className="pt-3 border-t border-slate-800/80 space-y-1.5 text-xs">
              <div className={geminiTestResult.connection.success ? 'text-emerald-400 font-medium' : 'text-rose-400 font-medium'}>
                {geminiTestResult.connection.success ? 'Connection succeeded' : 'Connection failed'} ·{' '}
                <span className="font-normal text-slate-300 whitespace-pre-wrap break-words">
                  {geminiTestResult.connection.message}
                </span>
              </div>
              <div className="text-slate-400">
                Tool calling:{' '}
                <span className={geminiTestResult.capabilities.supportsTools ? 'text-emerald-400' : 'text-amber-300'}>
                  {geminiTestResult.capabilities.supportsTools ? 'Supported' : 'Not verified'}
                </span>
                {' · '}
                <span className="whitespace-pre-wrap break-words">{geminiTestResult.capabilities.notes}</span>
              </div>
              {geminiTestResult.capabilities.warning && (
                <div className="rounded border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-amber-200 whitespace-pre-wrap break-words">
                  {geminiTestResult.capabilities.warning}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="border border-slate-800 bg-[#0e141f] rounded-lg p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Ollama</h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Endpoint source: <span className="font-mono text-slate-300">{ollamaConfig?.source ?? 'default'}</span>
                {ollamaConfig?.allowedHostsConfigured ? ' · Custom host allowlist active' : ' · Loopback only'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onRefreshOllamaModels(endpointInput.trim() || undefined)}
              disabled={busyAction === 'ollama-models'}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-45 text-xs text-slate-200 px-2.5 py-1.5 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              {busyAction === 'ollama-models' ? 'Loading...' : 'Refresh models'}
            </button>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="ollama-endpoint-input" className="block text-xs text-slate-300">
              Ollama endpoint URL
            </label>
            <div className="flex flex-wrap sm:flex-nowrap gap-2">
              <input
                id="ollama-endpoint-input"
                type="url"
                value={endpointInput}
                onChange={(e) => setEndpointInput(e.target.value)}
                placeholder="http://localhost:11434"
                className="flex-1 min-w-0 rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-mono text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
              <button
                type="button"
                disabled={busyAction === 'save-ollama'}
                onClick={() => onSaveOllamaEndpoint(endpointInput.trim() || null)}
                className="rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-45 text-xs text-slate-100 px-3 py-2 whitespace-nowrap shrink-0"
              >
                {busyAction === 'save-ollama' ? 'Saving...' : 'Save'}
              </button>
              <button
                type="button"
                disabled={busyAction === 'save-ollama'}
                onClick={() => onSaveOllamaEndpoint(null)}
                className="rounded-md border border-slate-800 hover:bg-slate-900 disabled:opacity-45 text-xs text-slate-400 hover:text-slate-200 px-3 py-2 whitespace-nowrap shrink-0"
              >
                Reset
              </button>
            </div>
          </div>

          <div>
            <label htmlFor="ollama-model-select" className="block text-xs text-slate-300 mb-1.5">
              Installed Ollama model
            </label>
            {ollamaModels.length > 0 ? (
              <select
                id="ollama-model-select"
                value={ollamaModel}
                onChange={(e) => setOllamaModel(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                {ollamaModel && !ollamaModels.includes(ollamaModel) && (
                  <option value={ollamaModel}>{ollamaModel}</option>
                )}
                {ollamaModels.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            ) : (
              <input
                id="ollama-model-select"
                type="text"
                value={ollamaModel}
                onChange={(e) => setOllamaModel(e.target.value)}
                placeholder="No models discovered — enter model tag"
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
            )}
            {ollamaModelsError && (
              <p className="text-xs text-rose-300 mt-1.5 whitespace-pre-wrap break-words">{ollamaModelsError}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyAction === 'test-ollama'}
              onClick={() => {
                setSelectedProvider('ollama');
                void onTestOllama(ollamaModel.trim(), endpointInput.trim() || undefined);
              }}
              className="rounded-md border border-slate-700 hover:bg-slate-800 disabled:opacity-45 text-xs font-medium text-slate-100 px-3.5 py-2 whitespace-nowrap shrink-0"
            >
              {busyAction === 'test-ollama' ? 'Probing...' : 'Test & probe Ollama'}
            </button>
            {activeSession && (
              <button
                type="button"
                disabled={busyAction === 'apply-provider' || !ollamaModel.trim() || isOllamaActive}
                onClick={() =>
                  onApplyToSession({
                    provider: 'ollama',
                    model: ollamaModel.trim(),
                    ollamaEndpoint: endpointInput.trim() || null,
                  })
                }
                className={
                  isOllamaActive
                    ? 'rounded-md border border-slate-700 bg-slate-900 text-slate-400 text-xs font-medium px-3.5 py-2 whitespace-nowrap shrink-0'
                    : 'rounded-md bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-xs font-semibold px-3.5 py-2 whitespace-nowrap shrink-0'
                }
              >
                {isOllamaActive ? 'Active in session' : 'Use Ollama in session'}
              </button>
            )}
          </div>

          {ollamaTestResult && (
            <div className="pt-3 border-t border-slate-800/80 space-y-2 text-xs">
              <div className={ollamaTestResult.connection.success ? 'text-emerald-400 font-medium' : 'text-rose-400 font-medium'}>
                {ollamaTestResult.connection.success ? 'Connection succeeded' : 'Connection failed'} ·{' '}
                <span className="font-normal text-slate-300 whitespace-pre-wrap break-words">
                  {ollamaTestResult.connection.message}
                </span>
              </div>
              <div className="text-slate-400 space-y-0.5">
                <div>
                  Advertised tool support:{' '}
                  <span className="font-mono text-slate-200">
                    {ollamaTestResult.capabilities.advertisedToolSupport === null
                      ? 'unknown'
                      : String(ollamaTestResult.capabilities.advertisedToolSupport)}
                  </span>
                  {' · '}
                  Functional probe:{' '}
                  <span
                    className={
                      ollamaTestResult.capabilities.functionalProbePassed
                        ? 'text-emerald-400 font-medium'
                        : 'text-amber-300 font-medium'
                    }
                  >
                    {!ollamaTestResult.capabilities.probeExecuted
                      ? 'Not executed'
                      : ollamaTestResult.capabilities.functionalProbePassed
                        ? 'Passed'
                        : 'Failed'}
                  </span>
                </div>
                <div className="whitespace-pre-wrap break-words">{ollamaTestResult.capabilities.notes}</div>
              </div>

              {ollamaTestResult.capabilities.warning && (
                <div
                  role="alert"
                  className="rounded-md border border-amber-500/45 bg-amber-950/35 px-3 py-2.5 flex items-start gap-2 text-amber-100"
                >
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                  <p className="whitespace-pre-wrap break-words">{ollamaTestResult.capabilities.warning}</p>
                </div>
              )}

              {ollamaTestResult.capabilities.error && (
                <p className="text-rose-300 whitespace-pre-wrap break-words">
                  Probe error: {ollamaTestResult.capabilities.error}
                </p>
              )}
            </div>
          )}
        </section>
      </div>

      {activeTest?.capabilities.rawProbe && (
        <section className="border border-slate-800 bg-[#0e141f] rounded-lg">
          <button
            type="button"
            aria-expanded={rawOpen}
            onClick={() => setRawOpen((v) => !v)}
            className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-slate-900/60 transition-colors rounded-lg"
          >
            <div className="flex items-center gap-2 min-w-0">
              {rawOpen ? (
                <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" aria-hidden="true" />
              )}
              <span className="text-sm font-medium text-slate-200">
                Raw probe inspector ({activeTest.capabilities.rawProbe.provider} ·{' '}
                <span className="font-mono">{activeTest.capabilities.rawProbe.model}</span>)
              </span>
            </div>
            <span className="text-xs text-slate-500 whitespace-nowrap shrink-0">
              {rawOpen ? 'Hide' : 'Inspect'}
            </span>
          </button>

          {rawOpen && (
            <div className="px-5 pb-5 pt-2 border-t border-slate-800 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono tabular-nums text-slate-300">
                <div>
                  <span className="text-slate-500 font-sans">HTTP status: </span>
                  {activeTest.capabilities.rawProbe.httpStatus ?? '—'}
                </div>
                <div>
                  <span className="text-slate-500 font-sans">Done reason: </span>
                  {activeTest.capabilities.rawProbe.doneReason ?? '—'}
                </div>
                <div>
                  <span className="text-slate-500 font-sans">Template has tools: </span>
                  {activeTest.capabilities.rawProbe.templateHasTools === null ||
                  activeTest.capabilities.rawProbe.templateHasTools === undefined
                    ? '—'
                    : String(activeTest.capabilities.rawProbe.templateHasTools)}
                </div>
              </div>

              {activeTest.capabilities.rawProbe.assistantContent && (
                <div className="space-y-1">
                  <div className="text-xs text-slate-400">Assistant content</div>
                  <pre className="rounded-md border border-slate-800 bg-slate-950 p-3 text-xs font-mono text-slate-200 whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                    {activeTest.capabilities.rawProbe.assistantContent}
                  </pre>
                </div>
              )}

              <div className="space-y-1">
                <div className="text-xs text-slate-400">
                  Full diagnostic JSON
                  {activeTest.capabilities.rawProbe.rawResponseTruncated ? ' (raw response truncated)' : ''}
                </div>
                <pre
                  data-testid="raw-probe-output"
                  className="rounded-md border border-slate-800 bg-[#070a10] p-3 text-xs font-mono text-slate-300 whitespace-pre-wrap break-words max-h-80 overflow-y-auto"
                >
                  {safeJsonPretty(activeTest.capabilities.rawProbe)}
                </pre>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
