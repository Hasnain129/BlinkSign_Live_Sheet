import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  ConnectionTestResult,
  DataCenterOption,
  ZohoDataCenterCode,
  ZohoOAuthDiagnostic,
  ZohoPublicConfigStatus,
} from '../types';
import {
  diagnoseZohoOAuth,
  fetchOAuthAuthorizeUrl,
  fetchZohoConfig,
  resetZohoRuntimeConfig,
  revealRefreshToken,
  saveZohoConfig,
  testZohoConnection,
} from '../utils/apiClient';

interface ConnectionSettingsProps {
  configStatus: ZohoPublicConfigStatus | null;
  dataCenters: DataCenterOption[];
  hasData: boolean;
  onBackToSheet: () => void;
  onConfigSavedAndSync: (nextStatus: ZohoPublicConfigStatus) => void;
}

export function ConnectionSettings({
  configStatus,
  dataCenters,
  hasData,
  onBackToSheet,
  onConfigSavedAndSync,
}: ConnectionSettingsProps) {
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [orgId, setOrgId] = useState(configStatus?.orgId || '666337204');
  const [workspaceId, setWorkspaceId] = useState(
    configStatus?.workspaceId || '1700113000001852001',
  );
  const [viewId, setViewId] = useState(configStatus?.viewId || '1700113000088101002');
  const [dataCenter, setDataCenter] = useState<ZohoDataCenterCode>(
    configStatus?.dataCenter || 'com',
  );

  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [oauthConnecting, setOauthConnecting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [formMessage, setFormMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [liveConfig, setLiveConfig] = useState<ZohoPublicConfigStatus | null>(configStatus);

  // Administrator re-authentication state for copying the refresh token
  const [showReauthPrompt, setShowReauthPrompt] = useState(false);
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthBusy, setReauthBusy] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [revealedMeta, setRevealedMeta] = useState<{
    source: 'oauth-callback' | 'env' | 'runtime';
    validated?: boolean;
    dataCenter?: ZohoDataCenterCode;
    tokenLength?: number;
    segmentCount?: number;
    matchesEnvSecret?: boolean;
  } | null>(null);
  const [showPlaintextToken, setShowPlaintextToken] = useState(false);
  const [copiedRefreshToken, setCopiedRefreshToken] = useState(false);
  const [diagnosing, setDiagnosing] = useState(false);
  const [diagnostic, setDiagnostic] = useState<ZohoOAuthDiagnostic | null>(null);

  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | null>(null);
  const wipeTimerRef = useRef<number | null>(null);

  const clearRevealedToken = () => {
    if (wipeTimerRef.current !== null) {
      window.clearTimeout(wipeTimerRef.current);
      wipeTimerRef.current = null;
    }
    setRevealedToken(null);
    setRevealedMeta(null);
    setShowPlaintextToken(false);
    setCopiedRefreshToken(false);
  };

  useEffect(() => {
    setLiveConfig(configStatus);
    if (!configStatus) return;
    setOrgId(configStatus.orgId || '666337204');
    setWorkspaceId(configStatus.workspaceId || '1700113000001852001');
    setViewId(configStatus.viewId || '1700113000088101002');
    setDataCenter(configStatus.dataCenter || 'com');
  }, [configStatus]);

  // Clear any revealed token when leaving Connection Settings
  useEffect(() => {
    return () => {
      if (wipeTimerRef.current !== null) window.clearTimeout(wipeTimerRef.current);
    };
  }, []);

  const refreshLiveConfig = async () => {
    try {
      const latest = await fetchZohoConfig();
      setLiveConfig(latest);
    } catch {
      // Keep current config state
    }
  };

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!popupRef.current || event.source !== popupRef.current) return;
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setOauthConnecting(false);
        clearRevealedToken();
        setDiagnostic(null);
        void refreshLiveConfig();
        setFormMessage({
          type: 'success',
          text: 'Zoho OAuth authorized and validated against Zoho token server. Click "Copy Refresh Token" below to copy the newly issued refresh_token and save it as ZOHO_REFRESH_TOKEN in both AI Studio Secrets and Vercel Environment Variables.',
        });
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setOauthConnecting(false);
        void refreshLiveConfig();
        setFormMessage({
          type: 'error',
          text: String(event.data?.error || 'Zoho authorization failed.'),
        });
      }
    };
    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, []);

  const browserRedirectUri = `${window.location.origin}/auth/callback`;
  const serverRedirectUri = (liveConfig ?? configStatus)?.redirectUri;
  const redirectUri = serverRedirectUri || browserRedirectUri;
  const hasOriginMismatch = Boolean(serverRedirectUri && serverRedirectUri !== browserRedirectUri);
  const selectedDc = dataCenters.find((d) => d.code === dataCenter) ?? dataCenters[0];

  const buildPayload = () => ({
    clientId: clientId.trim() || undefined,
    clientSecret: clientSecret.trim() || undefined,
    refreshToken: refreshToken.trim() || undefined,
    orgId: orgId.trim() || undefined,
    workspaceId: workspaceId.trim() || undefined,
    viewId: viewId.trim() || undefined,
    dataCenter,
  });

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    setFormMessage(null);
    try {
      const result = await testZohoConnection(buildPayload());
      setTestResult(result);
    } finally {
      setTesting(false);
    }
  };

  const handleSaveAndConnect = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormMessage(null);
    setTestResult(null);
    try {
      const saved = await saveZohoConfig(buildPayload());
      // Clear secret fields from React state immediately after sending to server
      setClientSecret('');
      setRefreshToken('');
      setClientId('');
      setFormMessage({
        type: 'success',
        text: 'Connection settings saved securely in server memory.',
      });
      onConfigSavedAndSync(saved.config);
    } catch (err) {
      setFormMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not save connection settings.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleStartOAuth = async () => {
    setFormMessage(null);
    setOauthConnecting(true);
    try {
      // Save Client ID, Client Secret, Org ID, Workspace, View, and DC first if provided
      if (clientId.trim() || clientSecret.trim() || orgId.trim()) {
        await saveZohoConfig({
          clientId: clientId.trim() || undefined,
          clientSecret: clientSecret.trim() || undefined,
          orgId: orgId.trim() || undefined,
          workspaceId: workspaceId.trim() || undefined,
          viewId: viewId.trim() || undefined,
          dataCenter,
        });
      }
      const { url } = await fetchOAuthAuthorizeUrl();
      const popup = window.open(url, 'zoho_oauth_popup', 'width=600,height=720');
      if (!popup) {
        setOauthConnecting(false);
        setFormMessage({
          type: 'error',
          text: 'Popups were blocked by your browser. Please allow popups for this site and try again.',
        });
        return;
      }
      popupRef.current = popup;
      stopPolling();
      pollRef.current = window.setInterval(() => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setOauthConnecting(false);
      }, 500);
    } catch (err) {
      setOauthConnecting(false);
      setFormMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to start Zoho OAuth flow.',
      });
    }
  };

  const handleResetOverrides = async () => {
    try {
      const res = await resetZohoRuntimeConfig();
      setClientId('');
      setClientSecret('');
      setRefreshToken('');
      setOrgId(res.config.orgId || '');
      setWorkspaceId(res.config.workspaceId);
      setViewId(res.config.viewId);
      setDataCenter(res.config.dataCenter);
      setFormMessage({
        type: 'success',
        text: 'Cleared in-memory overrides and reverted to server environment variables.',
      });
    } catch (err) {
      setFormMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Failed to reset overrides.',
      });
    }
  };

  const copyTextToClipboard = async (value: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = value;
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(el);
        return ok;
      } catch {
        return false;
      }
    }
  };

  const handleCopyRedirectUri = async () => {
    const ok = await copyTextToClipboard(redirectUri);
    if (ok) {
      setCopiedUri(true);
      window.setTimeout(() => setCopiedUri(false), 1600);
    }
  };

  const handleVerifyAndCopyRefreshToken = async () => {
    setReauthError(null);
    if (!reauthPassword) {
      setReauthError('Enter your administrator access password.');
      return;
    }
    setReauthBusy(true);
    try {
      const result = await revealRefreshToken(reauthPassword);
      setReauthPassword('');
      setShowReauthPrompt(false);
      setRevealedToken(result.refreshToken);
      setRevealedMeta({
        source: result.source,
        validated: result.validated,
        dataCenter: result.dataCenter,
        tokenLength: result.tokenLength,
        segmentCount: result.segmentCount,
        matchesEnvSecret: result.matchesEnvSecret,
      });
      setShowPlaintextToken(false);

      const copied = await copyTextToClipboard(result.refreshToken);
      setCopiedRefreshToken(copied);

      if (wipeTimerRef.current !== null) window.clearTimeout(wipeTimerRef.current);
      // Automatically wipe the refresh token from browser memory after 30 seconds
      wipeTimerRef.current = window.setTimeout(() => {
        clearRevealedToken();
      }, 30_000);
    } catch (err) {
      setReauthError(err instanceof Error ? err.message : 'Verification failed.');
    } finally {
      setReauthBusy(false);
    }
  };

  const handleCopyRevealedAgain = async () => {
    if (!revealedToken) return;
    const copied = await copyTextToClipboard(revealedToken);
    setCopiedRefreshToken(copied);
  };

  const handleRunDiagnostic = async () => {
    setDiagnosing(true);
    setDiagnostic(null);
    try {
      const res = await diagnoseZohoOAuth();
      setDiagnostic(res);
    } catch (err) {
      setFormMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Unable to run OAuth diagnostic.',
      });
    } finally {
      setDiagnosing(false);
    }
  };

  const activeConfig = liveConfig ?? configStatus;

  return (
    <div className="flex-1 overflow-y-auto bg-[#f8f9fa]">
      <div className="max-w-[1120px] mx-auto px-6 py-8">
        <div className="flex items-center justify-between gap-4 mb-6">
          <div>
            <div className="flex items-center gap-3 mb-1">
              {hasData && (
                <button
                  type="button"
                  onClick={onBackToSheet}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back to sheet
                </button>
              )}
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              Zoho Analytics Connection
            </h1>
            <p className="text-sm text-slate-600 mt-1">
              Connect directly to the official Zoho Analytics REST API v2 with read-only{' '}
              <code className="font-mono text-xs bg-slate-200/70 px-1.5 py-0.5 rounded">
                ZohoAnalytics.data.read
              </code>{' '}
              access.
            </p>
          </div>
        </div>

        {/* Status notice when missing credentials */}
        {configStatus && !configStatus.configured && (
          <div className="mb-6 bg-[#fef7e0] border border-[#f5d576] rounded-lg px-4 py-3 flex items-start gap-3">
            <ShieldAlert className="w-4 h-4 text-[#b06000] shrink-0 mt-0.5" />
            <div className="text-xs text-[#6d3d00] leading-relaxed">
              <span className="font-semibold">Credentials required before loading live data.</span>{' '}
              Missing: {configStatus.missingFields.join(', ')}. No placeholder or mock data is
              displayed.
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* Connection Form */}
          <form
            onSubmit={handleSaveAndConnect}
            className="lg:col-span-7 bg-white border border-[#e2e5e9] rounded-xl p-6 space-y-5"
          >
            <div className="flex items-center justify-between border-b border-[#e2e5e9] pb-3.5">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[#188038]" />
                <h2 className="text-sm font-semibold text-slate-900">
                  Server-Side OAuth Credentials
                </h2>
              </div>
              <span className="text-xs text-slate-500">
                Source:{' '}
                {configStatus?.source === 'env'
                  ? 'Environment secrets'
                  : configStatus?.source === 'runtime'
                    ? 'Server memory'
                    : configStatus?.source === 'mixed'
                      ? 'Env + server memory'
                      : 'Not configured'}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label
                  htmlFor="zoho-dc"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Zoho Data Center
                </label>
                <select
                  id="zoho-dc"
                  value={dataCenter}
                  onChange={(e) => setDataCenter(e.target.value as ZohoDataCenterCode)}
                  className="w-full h-9 px-3 text-sm bg-white border border-[#d0d7de] rounded-md text-slate-900 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                >
                  {dataCenters.map((dc) => (
                    <option key={dc.code} value={dc.code}>
                      {dc.label} — {dc.analyticsApiUrl.replace('https://', '')}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-2">
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="zoho-client-id" className="text-xs font-medium text-slate-700">
                    Zoho Client ID
                  </label>
                  {configStatus?.hasClientId && (
                    <span className="text-[11px] font-mono text-[#188038]">
                      Configured ({configStatus.clientIdHint})
                    </span>
                  )}
                </div>
                <input
                  id="zoho-client-id"
                  type="text"
                  autoComplete="off"
                  value={clientId}
                  onChange={(e) => setClientId(e.target.value)}
                  placeholder={
                    configStatus?.hasClientId
                      ? 'Leave blank to keep configured Client ID'
                      : '1000.XXXXXXXXXXXXXXXXXXXX'
                  }
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
              </div>

              <div className="sm:col-span-2">
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="zoho-client-secret" className="text-xs font-medium text-slate-700">
                    Zoho Client Secret
                  </label>
                  {configStatus?.hasClientSecret && (
                    <span className="text-[11px] text-[#188038] font-medium">
                      Configured on server
                    </span>
                  )}
                </div>
                <input
                  id="zoho-client-secret"
                  type="password"
                  autoComplete="new-password"
                  value={clientSecret}
                  onChange={(e) => setClientSecret(e.target.value)}
                  placeholder={
                    configStatus?.hasClientSecret
                      ? 'Leave blank to keep configured secret'
                      : 'Enter Zoho OAuth Client Secret'
                  }
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
              </div>

              <div className="sm:col-span-2">
                <div className="flex items-center justify-between mb-1.5">
                  <label htmlFor="zoho-refresh-token" className="text-xs font-medium text-slate-700">
                    Zoho Refresh Token
                  </label>
                  {activeConfig?.hasRefreshToken && (
                    <span className="text-[11px] text-[#188038] font-medium">
                      {activeConfig.refreshTokenSource === 'env'
                        ? 'Active from Settings → Secrets'
                        : 'Stored in server memory'}
                    </span>
                  )}
                </div>
                <input
                  id="zoho-refresh-token"
                  type="password"
                  autoComplete="new-password"
                  value={refreshToken}
                  onChange={(e) => setRefreshToken(e.target.value)}
                  placeholder={
                    activeConfig?.hasRefreshToken
                      ? 'Leave blank to keep configured refresh token'
                      : '1000.xxxxxxxx.xxxxxxxx (or authorize below)'
                  }
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />

                {/* One-time Administrator Refresh Token Status & Secure Copy */}
                <div className="mt-2.5 bg-[#f8f9fa] border border-[#e2e5e9] rounded-md p-3 space-y-2.5">
                  {activeConfig?.refreshTokenEnvInvalid && !activeConfig?.refreshTokenOverrideActive && (
                    <div
                      role="alert"
                      className="text-[11px] text-[#c5221f] bg-[#fce8e6] border border-[#f6aea9] rounded px-2.5 py-2 leading-relaxed"
                    >
                      <strong>Action required:</strong>{' '}
                      {activeConfig.refreshTokenEnvError ||
                        'The ZOHO_REFRESH_TOKEN value stored in Settings → Secrets was rejected by Zoho.'}{' '}
                      Click <strong>Re-authorize Zoho</strong> below (or paste a valid refresh token
                      above and save), then use <strong>Copy Refresh Token</strong> to replace the
                      secret in <strong>Settings → Secrets</strong>.
                    </div>
                  )}

                  {activeConfig?.refreshTokenOverrideActive && (
                    <div className="text-[11px] text-[#137333] bg-[#e6f4ea] border border-[#a8dab5] rounded px-2.5 py-2 leading-relaxed">
                      <strong>Replacement token active:</strong> Zoho is now using your newly
                      provided refresh token instead of the old environment secret. Click{' '}
                      <strong>Copy Refresh Token</strong> below and update{' '}
                      <code className="font-mono">ZOHO_REFRESH_TOKEN</code> in{' '}
                      <strong>Settings → Secrets</strong> so it persists across restarts.
                    </div>
                  )}

                  {activeConfig?.oauthCallbackReceivedRefreshToken === false && (
                    <div className="text-[11px] text-[#b06000] bg-[#fef7e0] border border-[#f5d576] rounded px-2.5 py-2 leading-relaxed">
                      The previous Zoho OAuth callback did <strong>not</strong> include a new{' '}
                      <code className="font-mono">refresh_token</code>. Click{' '}
                      <strong>Re-authorize Zoho</strong> below (uses{' '}
                      <code className="font-mono">access_type=offline</code> and{' '}
                      <code className="font-mono">prompt=consent</code>) to generate one.
                    </div>
                  )}

                  {activeConfig?.hasRefreshToken && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-slate-700">
                            {activeConfig.refreshTokenOverrideActive
                              ? 'Replacement token active (copy to Settings → Secrets to persist)'
                              : activeConfig.refreshTokenSource === 'env'
                                ? activeConfig.refreshTokenEnvInvalid
                                  ? 'Stored secret rejected by Zoho (ZOHO_REFRESH_TOKEN)'
                                  : 'Permanent secret active (ZOHO_REFRESH_TOKEN)'
                                : 'Refresh token ready — save to Settings → Secrets for persistence'}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 truncate mt-0.5">
                            {revealedToken && showPlaintextToken
                              ? revealedToken
                              : `•••••••••••••••••••••••• ${activeConfig.refreshTokenHint ? `(${activeConfig.refreshTokenHint})` : ''}`}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {revealedToken ? (
                            <>
                              <button
                                type="button"
                                onClick={() => setShowPlaintextToken((v) => !v)}
                                className="h-7 px-2 inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 bg-white border border-[#d0d7de] rounded hover:bg-slate-50"
                                title={showPlaintextToken ? 'Hide refresh token' : 'Reveal refresh token'}
                              >
                                {showPlaintextToken ? (
                                  <>
                                    <EyeOff className="w-3 h-3" />
                                    Hide
                                  </>
                                ) : (
                                  <>
                                    <Eye className="w-3 h-3" />
                                    Show
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleCopyRevealedAgain()}
                                className="h-7 px-2.5 inline-flex items-center gap-1 text-[11px] font-medium text-white bg-[#188038] hover:bg-[#137333] rounded"
                              >
                                {copiedRefreshToken ? (
                                  <>
                                    <Check className="w-3 h-3" />
                                    Copied
                                  </>
                                ) : (
                                  <>
                                    <Copy className="w-3 h-3" />
                                    Copy Again
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={clearRevealedToken}
                                className="h-7 px-2 text-[11px] font-medium text-slate-600 hover:text-slate-900 rounded hover:bg-slate-200/70"
                              >
                                Mask
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setReauthError(null);
                                setReauthPassword('');
                                setShowReauthPrompt((v) => !v);
                              }}
                              className="h-7 px-2.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-800 bg-white border border-[#d0d7de] rounded hover:bg-slate-50 whitespace-nowrap"
                            >
                              <Lock className="w-3 h-3" />
                              Copy Refresh Token
                            </button>
                          )}
                        </div>
                      </div>

                      {revealedToken && (
                        <div className="space-y-1 text-[11px]">
                          <p className="text-[#137333]">
                            {copiedRefreshToken
                              ? 'Copied raw token to clipboard. Paste into ZOHO_REFRESH_TOKEN in both AI Studio Secrets and Vercel Environment Variables (auto-clears in 30s).'
                              : 'Clipboard write was blocked by the browser. Click "Show" to copy it manually (auto-clears in 30s).'}
                          </p>
                          {revealedMeta && (
                            <p className="font-mono text-[10.5px] text-slate-600">
                              Source:{' '}
                              <strong>
                                {revealedMeta.source === 'oauth-callback'
                                  ? 'Newly issued & validated OAuth callback'
                                  : revealedMeta.source === 'runtime'
                                    ? 'Server memory'
                                    : 'Environment secret (ZOHO_REFRESH_TOKEN)'}
                              </strong>
                              {revealedMeta.dataCenter ? ` · DC: .${revealedMeta.dataCenter}` : ''}
                              {revealedMeta.tokenLength ? ` · len=${revealedMeta.tokenLength}` : ''}
                              {revealedMeta.segmentCount ? ` · segments=${revealedMeta.segmentCount}` : ''}
                              {revealedMeta.source === 'env' && activeConfig?.refreshTokenEnvInvalid
                                ? ' · WARNING: This is the old rejected env token!'
                                : ''}
                            </p>
                          )}
                        </div>
                      )}

                      {showReauthPrompt && !revealedToken && (
                        <div className="bg-white border border-[#d0d7de] rounded-md p-2.5 space-y-2">
                          <label
                            htmlFor="reauth-admin-password"
                            className="block text-[11px] font-medium text-slate-700"
                          >
                            Re-enter administrator access password to copy ZOHO_REFRESH_TOKEN:
                          </label>
                          <div className="flex items-center gap-2">
                            <input
                              id="reauth-admin-password"
                              type="password"
                              autoComplete="current-password"
                              value={reauthPassword}
                              onChange={(e) => setReauthPassword(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleVerifyAndCopyRefreshToken();
                                }
                              }}
                              placeholder="Administrator password"
                              className="flex-1 h-8 px-2.5 text-xs bg-white border border-[#d0d7de] rounded text-slate-900 focus:outline-none focus:border-[#1a73e8]"
                            />
                            <button
                              type="button"
                              onClick={() => void handleVerifyAndCopyRefreshToken()}
                              disabled={reauthBusy}
                              className="h-8 px-3 text-[11px] font-medium text-white bg-[#188038] hover:bg-[#137333] disabled:opacity-60 rounded whitespace-nowrap"
                            >
                              {reauthBusy ? 'Verifying...' : 'Verify & Copy'}
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setShowReauthPrompt(false);
                                setReauthPassword('');
                                setReauthError(null);
                              }}
                              className="h-8 px-2 text-[11px] text-slate-600 hover:text-slate-900"
                            >
                              Cancel
                            </button>
                          </div>
                          {reauthError && (
                            <p role="alert" className="text-[11px] text-[#c5221f]">
                              {reauthError}
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-[#e2e5e9]">
                    <span className="text-[11px] text-slate-500">
                      {activeConfig?.hasRefreshToken
                        ? 'Need a new token? Issue one with offline access & consent:'
                        : 'One-time admin setup: authorize via Zoho OAuth 2.0 popup:'}
                    </span>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => void handleRunDiagnostic()}
                        disabled={diagnosing}
                        className="text-xs font-medium text-slate-700 hover:underline whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        {diagnosing ? 'Checking...' : 'Verify Token'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleStartOAuth()}
                        disabled={oauthConnecting}
                        className="text-xs font-medium text-[#1a73e8] hover:underline whitespace-nowrap shrink-0 disabled:opacity-50"
                      >
                        {oauthConnecting
                          ? 'Waiting for Zoho...'
                          : activeConfig?.hasRefreshToken ||
                              activeConfig?.oauthCallbackReceivedRefreshToken === false
                            ? 'Re-authorize Zoho'
                            : 'Authorize with Zoho'}
                      </button>
                    </div>
                  </div>

                  {diagnostic && (
                    <div
                      role="status"
                      className={`rounded border px-2.5 py-2 text-[11px] space-y-1 font-mono ${
                        diagnostic.tokenExchangeOk
                          ? 'bg-[#e6f4ea] border-[#a8dab5] text-[#137333]'
                          : 'bg-[#fce8e6] border-[#f6aea9] text-[#c5221f]'
                      }`}
                    >
                      <div className="font-sans font-semibold">
                        {diagnostic.tokenExchangeOk
                          ? `Verified: Zoho issued a live access token (expires in ${Math.round((diagnostic.expiresInSec ?? 3600) / 60)} min).`
                          : `Validation failed${diagnostic.zohoError ? ` (${diagnostic.zohoError})` : ''}: ${diagnostic.errorMessage ?? 'Rejected by Zoho.'}`}
                      </div>
                      <div className="text-[10.5px] opacity-90">
                        DC: .{diagnostic.dataCenter} · Endpoint: {diagnostic.oauthTokenUrl}
                      </div>
                      <div className="text-[10.5px] opacity-90">
                        Client ID: {diagnostic.clientIdHint || 'missing'} ({diagnostic.clientIdSource}) ·
                        Secret: {diagnostic.clientSecretConfigured ? diagnostic.clientSecretSource : 'missing'}
                      </div>
                      <div className="text-[10.5px] opacity-90">
                        Refresh Token: {diagnostic.refreshTokenSource} · len={diagnostic.refreshTokenLength} ·
                        segments={diagnostic.refreshTokenDotSegments} · matchesEnv={String(diagnostic.matchesEnvSecret)}
                        {diagnostic.differsFromCachedAccessToken !== null
                          ? ` · distinctFromAccess=${String(diagnostic.differsFromCachedAccessToken)}`
                          : ''}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="sm:col-span-2 border-t border-[#e2e5e9] pt-4">
                <label htmlFor="zoho-org-id" className="block text-xs font-medium text-slate-700 mb-1.5">
                  Zoho Organization ID (<code className="font-mono text-[11px]">ZANALYTICS-ORGID</code>)
                </label>
                <input
                  id="zoho-org-id"
                  type="text"
                  inputMode="numeric"
                  value={orgId}
                  onChange={(e) => setOrgId(e.target.value)}
                  placeholder="e.g. 649382910"
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
              </div>

              <div>
                <label
                  htmlFor="zoho-workspace-id"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Workspace ID
                </label>
                <input
                  id="zoho-workspace-id"
                  type="text"
                  inputMode="numeric"
                  value={workspaceId}
                  onChange={(e) => setWorkspaceId(e.target.value)}
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
              </div>

              <div>
                <label htmlFor="zoho-view-id" className="block text-xs font-medium text-slate-700 mb-1.5">
                  View ID
                </label>
                <input
                  id="zoho-view-id"
                  type="text"
                  inputMode="numeric"
                  value={viewId}
                  onChange={(e) => setViewId(e.target.value)}
                  className="w-full h-9 px-3 text-sm font-mono bg-white border border-[#d0d7de] rounded-md text-slate-900 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15"
                />
              </div>
            </div>

            {/* Target Endpoint Preview */}
            <div className="bg-[#f8f9fa] border border-[#e2e5e9] rounded-md px-3 py-2.5 text-[11px] font-mono text-slate-600 break-all space-y-1">
              <div>
                <span className="font-sans font-medium text-slate-500 mr-1.5">Create Job:</span>
                GET {selectedDc?.analyticsApiUrl}/restapi/v2/bulk/workspaces/{workspaceId || '{workspaceId}'}/views/
                {viewId || '{viewId}'}/data?CONFIG=&#123;&quot;responseFormat&quot;:&quot;json&quot;&#125;
              </div>
              <div>
                <span className="font-sans font-medium text-slate-500 mr-1.5">Poll Status:</span>
                GET {selectedDc?.analyticsApiUrl}/restapi/v2/bulk/workspaces/{workspaceId || '{workspaceId}'}/exportjobs/&#123;jobId&#125;
              </div>
            </div>

            {testResult && (
              <div
                role="status"
                className={`rounded-md px-3.5 py-3 text-xs border flex items-start gap-2.5 ${
                  testResult.ok
                    ? 'bg-[#e6f4ea] border-[#a8dab5] text-[#137333]'
                    : 'bg-[#fce8e6] border-[#f6aea9] text-[#c5221f]'
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                ) : (
                  <XCircle className="w-4 h-4 shrink-0 mt-0.5" />
                )}
                <div className="space-y-1">
                  {testResult.ok ? (
                    <>
                      <p className="font-semibold">
                        Bulk Export verified — {testResult.rowCount?.toLocaleString()} rows ×{' '}
                        {testResult.columnCount} columns ({testResult.durationMs}ms)
                      </p>
                      {(testResult.jobId || testResult.jobCode) && (
                        <p className="font-mono text-[11px] text-[#1e5c31]">
                          {testResult.jobId ? `Job ID: ${testResult.jobId}` : ''}
                          {testResult.jobId && testResult.jobCode ? ' · ' : ''}
                          {testResult.jobCode
                            ? `Code: ${testResult.jobCode} (${testResult.jobStatus ?? 'COMPLETED'})`
                            : ''}
                        </p>
                      )}
                      {testResult.sampleColumns && testResult.sampleColumns.length > 0 && (
                        <p className="text-[#1e5c31]">
                          Detected columns: {testResult.sampleColumns.join(', ')}
                          {(testResult.columnCount ?? 0) > testResult.sampleColumns.length
                            ? ', ...'
                            : ''}
                        </p>
                      )}
                    </>
                  ) : (
                    <p>{testResult.error}</p>
                  )}
                </div>
              </div>
            )}

            {formMessage && (
              <div
                role="status"
                className={`rounded-md px-3.5 py-2.5 text-xs border ${
                  formMessage.type === 'success'
                    ? 'bg-[#e6f4ea] border-[#a8dab5] text-[#137333]'
                    : 'bg-[#fce8e6] border-[#f6aea9] text-[#c5221f]'
                }`}
              >
                {formMessage.text}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[#e2e5e9]">
              <button
                type="button"
                onClick={() => void handleTestConnection()}
                disabled={testing || saving}
                className="inline-flex items-center gap-1.5 h-9 px-4 text-xs font-medium text-slate-800 bg-white border border-[#d0d7de] rounded-md hover:bg-[#f8f9fa] disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
                {testing ? 'Testing...' : 'Test Connection'}
              </button>

              <div className="flex items-center gap-2">
                {configStatus && (configStatus.source === 'runtime' || configStatus.source === 'mixed') && (
                  <button
                    type="button"
                    onClick={() => void handleResetOverrides()}
                    className="h-9 px-3 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-md hover:bg-slate-100 whitespace-nowrap"
                  >
                    Reset overrides
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving || testing}
                  className="h-9 px-4 text-xs font-medium text-white bg-[#188038] hover:bg-[#137333] disabled:opacity-60 rounded-md transition-colors whitespace-nowrap"
                >
                  {saving ? 'Saving...' : 'Save & Fetch Live Data'}
                </button>
              </div>
            </div>
          </form>

          {/* Setup Guide Column */}
          <aside className="lg:col-span-5 space-y-5">
            <div className="bg-white border border-[#e2e5e9] rounded-xl p-6 space-y-4">
              <h2 className="text-sm font-semibold text-slate-900">
                Step-by-Step Zoho Credential Setup
              </h2>

              <ol className="space-y-3.5 text-xs text-slate-700 leading-relaxed list-decimal list-inside">
                <li>
                  Open the{' '}
                  <a
                    href="https://api-console.zoho.com/"
                    target="_blank"
                    rel="noreferrer"
                    className="text-[#1a73e8] hover:underline inline-flex items-center gap-0.5 font-medium"
                  >
                    Zoho API Console
                    <ExternalLink className="w-3 h-3" />
                  </a>{' '}
                  matching your Zoho account data center (for example <code className="font-mono">.com</code>,{' '}
                  <code className="font-mono">.eu</code>, <code className="font-mono">.in</code>).
                </li>
                <li>
                  Create a <strong>Server-based Application</strong> (or a{' '}
                  <strong>Self Client</strong> to generate a one-time grant code directly). Copy your{' '}
                  <strong>Client ID</strong> and <strong>Client Secret</strong>.
                </li>
                <li>
                  For interactive OAuth authorization, add this exact Authorized Redirect URI:
                  <div className="mt-1.5 flex items-center gap-1.5 bg-[#f8f9fa] border border-[#e2e5e9] rounded px-2.5 py-1.5">
                    <code className="font-mono text-[11px] text-slate-800 truncate flex-1">
                      {redirectUri}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyRedirectUri()}
                      className="text-slate-500 hover:text-slate-900 shrink-0"
                      aria-label="Copy redirect URI"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  {copiedUri && (
                    <span className="text-[11px] text-[#188038] mt-1 block">Copied to clipboard</span>
                  )}
                  {hasOriginMismatch && (
                    <span className="text-[11px] text-[#b06000] mt-1 block">
                      Note: Server <code className="font-mono">APP_URL</code> uses{' '}
                      <code className="font-mono">{serverRedirectUri}</code>, which differs from
                      this browser origin (<code className="font-mono">{browserRedirectUri}</code>).
                      Match both to avoid failed OAuth callbacks.
                    </span>
                  )}
                </li>
                <li>
                  Request the read-only scope{' '}
                  <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">
                    ZohoAnalytics.data.read
                  </code>{' '}
                  and exchange the authorization code for a permanent <strong>Refresh Token</strong>{' '}
                  (<code className="font-mono">access_type=offline</code>).
                </li>
                <li>
                  Find your <strong>Zoho Organization ID</strong> inside Zoho Analytics under{' '}
                  <strong>Settings → Organization Details</strong> (or Account icon → Org ID).
                </li>
                <li>
                  For persistent credentials across restarts, store these exact variable names in{' '}
                  <strong>Settings → Secrets</strong>:
                  <div className="mt-2 bg-[#f8f9fa] border border-[#e2e5e9] rounded p-2.5 font-mono text-[11px] text-slate-700 space-y-0.5">
                    <div>ZOHO_CLIENT_ID</div>
                    <div>ZOHO_CLIENT_SECRET</div>
                    <div>ZOHO_REFRESH_TOKEN</div>
                    <div>ZOHO_ORG_ID</div>
                    <div>ZOHO_WORKSPACE_ID</div>
                    <div>ZOHO_VIEW_ID</div>
                    <div>ZOHO_DATA_CENTER</div>
                    <div>APP_ACCESS_PASSWORD</div>
                  </div>
                </li>
              </ol>
            </div>

            <div className="bg-white border border-[#e2e5e9] rounded-xl p-5 flex items-start gap-3">
              <ShieldCheck className="w-4 h-4 text-[#188038] shrink-0 mt-0.5" />
              <div className="text-xs text-slate-600 leading-relaxed space-y-1">
                <p className="font-semibold text-slate-900">Security Guarantees</p>
                <p>
                  All Zoho tokens and requests run exclusively inside the Node.js backend. No
                  credentials are embedded in frontend bundles, browser storage, or API responses.
                  Only read-only GET requests are issued.
                </p>
              </div>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
}
