// 域名强授权 + 非破坏性 Web 安全体检前端 API 封装。
import { request } from './api.js';

export type DomainVerifyMethod = 'dns_txt' | 'well_known';
export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface SecurityFinding {
  id: string;
  severity: FindingSeverity;
  title: string;
  evidence: string;
  remediation: string;
}

export interface DomainAuthorization {
  id: number;
  domain: string;
  method: DomainVerifyMethod;
  token: string;
  txtHost: string;
  wellKnownUrl: string;
  verifiedAt: string | null;
  expiresAt: string | null;
  active: boolean;
  createdAt: string;
}

export interface SecurityAuditLog {
  id: number;
  domain: string;
  taskId: string | null;
  status: 'passed' | 'findings' | 'failed' | 'blocked';
  findings: SecurityFinding[];
  createdAt: string;
}

export interface SecurityAuditOverview {
  domains: DomainAuthorization[];
  logs: SecurityAuditLog[];
}

export interface VerifyDomainResponse {
  verified: boolean;
  reason?: string;
  detail?: string;
  domain?: DomainAuthorization;
}

export interface RunSecurityAuditResponse {
  logId: number;
  domain: string;
  status: 'passed' | 'findings' | 'failed';
  findings: SecurityFinding[];
  errors: Array<{ check: string; message: string }>;
  requestCount: number;
  durationMs: number;
  createdAt: string;
}

export const securityAuditApi = {
  list: () => request<SecurityAuditOverview>('/api/security-audit/domains'),
  createDomain: (domain: string, method: DomainVerifyMethod) =>
    request<{ domain: DomainAuthorization }>('/api/security-audit/domains', {
      method: 'POST',
      body: { domain, method },
    }),
  verifyDomain: (id: number) =>
    request<VerifyDomainResponse>(`/api/security-audit/domains/${id}/verify`, { method: 'POST' }),
  deleteDomain: (id: number) =>
    request<void>(`/api/security-audit/domains/${id}`, { method: 'DELETE' }),
  runAudit: (domain: string) =>
    request<RunSecurityAuditResponse>('/api/security-audit/run', {
      method: 'POST',
      body: { domain },
    }),
};
