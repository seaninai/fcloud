import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, Copy, Play, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { ApiRequestError, api } from '../api.js';
import { useI18n } from '../i18n.js';
import {
  securityAuditApi,
  type DomainAuthorization,
  type DomainVerifyMethod,
  type FindingSeverity,
  type RunSecurityAuditResponse,
  type SecurityAuditLog,
} from '../security-api.js';

const SEVERITY_COLORS: Record<FindingSeverity, string> = {
  critical: '#dc2626',
  high: '#ea580c',
  medium: '#d97706',
  low: '#2563eb',
  info: '#64748b',
};

export function SecurityAuditPage() {
  const navigate = useNavigate();
  const { lang } = useI18n();
  const zh = lang === 'zh';

  const [loading, setLoading] = useState(true);
  const [domains, setDomains] = useState<DomainAuthorization[]>([]);
  const [logs, setLogs] = useState<SecurityAuditLog[]>([]);
  const [domainInput, setDomainInput] = useState('');
  const [method, setMethod] = useState<DomainVerifyMethod>('dns_txt');
  const [busy, setBusy] = useState(false);
  const [verifyingId, setVerifyingId] = useState<number | null>(null);
  const [runningDomain, setRunningDomain] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [latestReport, setLatestReport] = useState<RunSecurityAuditResponse | null>(null);

  const load = useCallback(async () => {
    try {
      await api.me();
      const data = await securityAuditApi.list();
      setDomains(data.domains);
      setLogs(data.logs);
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 401) {
        navigate('/login', { replace: true });
        return;
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [navigate]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!domainInput.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await securityAuditApi.createDomain(domainInput.trim(), method);
      setDomains((prev) => [res.domain, ...prev]);
      setDomainInput('');
      setNotice(zh ? `已为 ${res.domain.domain} 生成验证令牌，请配置后点击「立即验证」。` : `Token created for ${res.domain.domain}. Configure it and click Verify.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleVerify = async (item: DomainAuthorization) => {
    setVerifyingId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await securityAuditApi.verifyDomain(item.id);
      if (res.verified && res.domain) {
        setDomains((prev) => prev.map((d) => (d.id === item.id ? res.domain! : d)));
        setNotice(zh ? `${item.domain} 所有权验证通过（7 天有效），现在可以执行安全体检。` : `${item.domain} verified (valid 7 days). Ready to audit.`);
      } else {
        setError(res.detail || (zh ? '验证未通过，请确认 DNS 记录或验证文件已生效。' : 'Verification failed. Check DNS TXT or well-known file.'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifyingId(null);
    }
  };

  const handleDelete = async (id: number) => {
    setError(null);
    try {
      await securityAuditApi.deleteDomain(id);
      setDomains((prev) => prev.filter((d) => d.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRun = async (domain: string) => {
    setRunningDomain(domain);
    setError(null);
    setNotice(null);
    try {
      const report = await securityAuditApi.runAudit(domain);
      setLatestReport(report);
      setNotice(
        zh
          ? `${domain} 被动安全体检完成：发出 ${report.requestCount} 次限速请求（${(report.durationMs / 1000).toFixed(1)}s），发现 ${report.findings.length} 项建议。`
          : `Audit finished for ${domain}: ${report.requestCount} rate-limited requests (${(report.durationMs / 1000).toFixed(1)}s), ${report.findings.length} findings.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await load();
    } finally {
      setRunningDomain(null);
    }
  };

  const copyText = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setNotice(zh ? '已复制到剪贴板' : 'Copied to clipboard');
  };

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--ink)', padding: '24px 16px 64px' }}>
      <div style={{ maxWidth: 920, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 }}>
        <header style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Link to="/app" className="icon-btn" title={zh ? '返回工作台' : 'Back to Workbench'}>
              <ArrowLeft size={18} />
            </Link>
            <ShieldCheck size={22} />
            <div>
              <h1 style={{ margin: 0, fontSize: 20 }}>
                {zh ? '网站安全体检（强授权 · 非破坏性）' : 'Web Security Audit (Authorized · Passive)'}
              </h1>
              <p style={{ margin: '2px 0 0', fontSize: 13, opacity: 0.72 }}>
                {zh
                  ? '仅对已验证所有权的公网域名执行只读检查（安全响应头 / Cookie / CORS / 敏感文件 / TLS 证书），严格限速并全程留痕。'
                  : 'Read-only passive checks (Headers / Cookies / CORS / Exposed Files / TLS) for ownership-verified public domains only.'}
              </p>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={() => void load()} title={zh ? '刷新' : 'Refresh'}>
            <RefreshCw size={16} />
          </button>
        </header>

        {error && (
          <div style={{ padding: '10px 14px', borderRadius: 10, border: '1px solid #dc2626', background: 'rgba(220,38,38,0.08)', color: '#dc2626', fontSize: 13 }}>
            {error}
          </div>
        )}
        {notice && (
          <div style={{ padding: '10px 14px', borderRadius: 10, border: '1px solid #16a34a', background: 'rgba(22,163,74,0.08)', color: '#15803d', fontSize: 13 }}>
            {notice}
          </div>
        )}

        {/* 1. 添加待验证域名 */}
        <section style={{ padding: 16, borderRadius: 14, border: '1px solid var(--line)', background: 'var(--surface)' }}>
          <h2 style={{ margin: '0 0 12px', fontSize: 15 }}>{zh ? '1. 登记域名并生成验证令牌' : '1. Register Domain & Generate Token'}</h2>
          <form onSubmit={handleCreate} style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <input
              type="text"
              value={domainInput}
              onChange={(e) => setDomainInput(e.target.value)}
              placeholder={zh ? '输入裸域名，如 example.com（不含 https://）' : 'Bare domain, e.g. example.com'}
              style={{ flex: '1 1 260px', padding: '9px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--bg)', color: 'var(--ink)' }}
            />
            <select
              value={method}
              onChange={(e) => setMethod(e.target.value as DomainVerifyMethod)}
              style={{ padding: '9px 12px', borderRadius: 10, border: '1px solid var(--line)', background: 'var(--bg)', color: 'var(--ink)' }}
            >
              <option value="dns_txt">{zh ? 'DNS TXT 记录（推荐）' : 'DNS TXT Record'}</option>
              <option value="well_known">{zh ? 'HTTPS .well-known 文件' : 'HTTPS .well-known File'}</option>
            </select>
            <button
              type="submit"
              disabled={busy || !domainInput.trim()}
              style={{ padding: '9px 16px', borderRadius: 10, border: 'none', background: 'var(--ink)', color: 'var(--bg)', fontWeight: 600, cursor: 'pointer' }}
            >
              {busy ? (zh ? '生成中…' : 'Creating…') : (zh ? '生成验证令牌' : 'Create Token')}
            </button>
          </form>
        </section>

        {/* 2. 域名授权列表 */}
        <section style={{ padding: 16, borderRadius: 14, border: '1px solid var(--line)', background: 'var(--surface)' }}>
          <h2 style={{ margin: '0 0 12px', fontSize: 15 }}>{zh ? '2. 域名所有权验证与发起体检' : '2. Domain Verifications & Run Audit'}</h2>
          {loading ? (
            <p style={{ opacity: 0.7, fontSize: 13 }}>{zh ? '加载中…' : 'Loading…'}</p>
          ) : domains.length === 0 ? (
            <p style={{ opacity: 0.7, fontSize: 13 }}>{zh ? '还没有登记域名。先在上方添加一个属于你的域名。' : 'No domains yet. Register one above.'}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {domains.map((item) => (
                <div key={item.id} style={{ padding: 12, borderRadius: 10, border: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <strong style={{ fontSize: 15 }}>{item.domain}</strong>
                      <span
                        style={{
                          fontSize: 12,
                          padding: '2px 8px',
                          borderRadius: 99,
                          background: item.active ? 'rgba(22,163,74,0.14)' : 'rgba(217,119,6,0.14)',
                          color: item.active ? '#15803d' : '#b45309',
                        }}
                      >
                        {item.active
                          ? (zh ? '已授权（7天有效）' : 'Verified')
                          : (zh ? '待验证' : 'Pending')}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {!item.active && (
                        <button
                          type="button"
                          disabled={verifyingId === item.id}
                          onClick={() => void handleVerify(item)}
                          style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--bg)', color: 'var(--ink)', cursor: 'pointer', fontSize: 13 }}
                        >
                          {verifyingId === item.id ? (zh ? '验证中…' : 'Verifying…') : (zh ? '立即验证' : 'Verify Now')}
                        </button>
                      )}
                      {item.active && (
                        <button
                          type="button"
                          disabled={runningDomain === item.domain}
                          onClick={() => void handleRun(item.domain)}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8, border: 'none', background: '#16a34a', color: '#fff', cursor: 'pointer', fontSize: 13, fontWeight: 600 }}
                        >
                          <Play size={13} />
                          {runningDomain === item.domain ? (zh ? '体检中…' : 'Auditing…') : (zh ? '开始安全体检' : 'Run Audit')}
                        </button>
                      )}
                      <button type="button" className="icon-btn" onClick={() => void handleDelete(item.id)} title={zh ? '删除' : 'Delete'}>
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.85, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {item.method === 'dns_txt' ? (
                      <>
                        <div>
                          {zh ? '添加 TXT 记录主机：' : 'DNS TXT Host: '}
                          <code>{item.txtHost}</code>
                          <button type="button" className="icon-btn" onClick={() => copyText(item.txtHost)} style={{ marginLeft: 4 }}>
                            <Copy size={12} />
                          </button>
                        </div>
                        <div>
                          {zh ? '记录值：' : 'Value: '}
                          <code>{item.token}</code>
                          <button type="button" className="icon-btn" onClick={() => copyText(item.token)} style={{ marginLeft: 4 }}>
                            <Copy size={12} />
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          {zh ? '上传纯文本文件至：' : 'Host plain-text file at: '}
                          <code>{item.wellKnownUrl}</code>
                        </div>
                        <div>
                          {zh ? '文件内容：' : 'Content: '}
                          <code>{item.token}</code>
                          <button type="button" className="icon-btn" onClick={() => copyText(item.token)} style={{ marginLeft: 4 }}>
                            <Copy size={12} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 3. 最新体检报告 */}
        {latestReport && (
          <section style={{ padding: 16, borderRadius: 14, border: '1px solid var(--line)', background: 'var(--surface)' }}>
            <h2 style={{ margin: '0 0 12px', fontSize: 15, display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={16} />
              {zh ? `最新报告：${latestReport.domain}` : `Latest Report: ${latestReport.domain}`}
            </h2>
            {latestReport.findings.length === 0 ? (
              <p style={{ color: '#15803d', fontSize: 14 }}>{zh ? '本次 5 项被动检查未发现风险项。' : 'No findings detected across all 5 passive checks.'}</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {latestReport.findings.map((f) => (
                  <div key={f.id} style={{ padding: 12, borderRadius: 10, border: '1px solid var(--line)', display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', padding: '2px 7px', borderRadius: 6, color: '#fff', background: SEVERITY_COLORS[f.severity] }}>
                        {f.severity}
                      </span>
                      <strong style={{ fontSize: 14 }}>{f.title}</strong>
                      <code style={{ fontSize: 11, opacity: 0.6 }}>{f.id}</code>
                    </div>
                    <div style={{ fontSize: 12, opacity: 0.85 }}>{zh ? '证据：' : 'Evidence: '}{f.evidence}</div>
                    <div style={{ fontSize: 12, opacity: 0.9 }}>{zh ? '修复建议：' : 'Remediation: '}{f.remediation}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* 4. 审计留痕历史 */}
        <section style={{ padding: 16, borderRadius: 14, border: '1px solid var(--line)', background: 'var(--surface)' }}>
          <h2 style={{ margin: '0 0 12px', fontSize: 15 }}>{zh ? '3. 安全体检审计留痕（最近 20 条）' : '3. Audit History (Last 20)'}</h2>
          {logs.length === 0 ? (
            <p style={{ opacity: 0.7, fontSize: 13 }}>{zh ? '暂无体检记录。' : 'No audit logs yet.'}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {logs.map((log) => (
                <div key={log.id} style={{ padding: '8px 12px', borderRadius: 8, border: '1px solid var(--line)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 13 }}>
                  <div>
                    <strong>{log.domain}</strong>
                    <span style={{ marginLeft: 10, opacity: 0.7 }}>{log.status} · {log.findings.length} {zh ? '项发现' : 'findings'}</span>
                  </div>
                  <span style={{ fontSize: 12, opacity: 0.6 }}>{new Date(log.createdAt).toLocaleString()}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
