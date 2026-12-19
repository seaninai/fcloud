// 沙箱公网出站只放行 TCP 80 / 443（2026-12 加固，防沙箱被当成跳板）。
//
// 两份清单必须**同一套**规则：
//   - `k8s/02-sandbox-netpol.yaml`（kubectl apply 路径）
//   - `charts/fcloud/templates/sandbox.yaml`（Helm 路径，线上用这个）
//
// 为什么用文本断言而不是 YAML 解析：仓库里没有 YAML 库（不引新依赖），
// 而这里要断言的恰好是「某段 YAML 文本里有没有这个键 / 这个端口」——
// 文本断言足够，而且**改坏时给出的 diff 最直观**（能直接看到少了 ports 段）。
// 同时按结构切段（按 `egress:` 后的 `- to:` 块），避免「文件里任何地方出现 443 就算过」这种假阳性。
//
// 这个文件守的是三条：
//   1. 公网那条 egress 规则**必须有** ports，且恰好是 TCP 80 / 443；
//   2. 公网那条 egress 规则**不能**是没有 ports 的全放行（那是 SSH / SMTP / RDP / 扫库的入口）；
//   3. 整个文件里不出现 22 / 25 / 465 / 587 / 3389 这些被滥用的端口。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${rel}`, import.meta.url)), 'utf8');

const netpolRaw = repo('k8s/02-sandbox-netpol.yaml');
const chartTpl = repo('charts/fcloud/templates/sandbox.yaml');

/**
 * 从一份 NetworkPolicy 文本里取「公网 egress 规则」那一段。
 *
 * 做法：切到 `cidr: 0.0.0.0/0`，向后取到下一个顶层 `- to:` 或 `---` / 数组结束，
 * 也就是这条规则自己的字段（现在的结构里它是 egress 的最后一条）。
 * 取不到时返回 null，由用例报错（而不是悄悄通过）。
 */
function publicEgressBlock(text: string): string | null {
  const start = text.indexOf('cidr: 0.0.0.0/0');
  if (start < 0) return null;
  const tail = text.slice(start);
  // 下一条 egress 规则的起点（顶格缩进的 `    - to:`）
  const nextRule = tail.search(/\n {4}- to:/);
  const docEnd = tail.search(/\n---/);
  const ends = [nextRule, docEnd].filter((n) => n >= 0);
  const end = ends.length ? Math.min(...ends) : tail.length;
  return tail.slice(0, end);
}

/** 把一段 YAML 里的 `- { protocol: TCP, port: 443 }` 收集成 [{protocol, port}]。 */
function portsIn(block: string): Array<{ protocol: string; port: number }> {
  const out: Array<{ protocol: string; port: number }> = [];
  // 两种写法都认：行内 map `{ protocol: TCP, port: 80 }` 与展开写法
  for (const match of block.matchAll(/protocol:\s*(\w+)\s*,\s*port:\s*(\d+)/g)) {
    out.push({ protocol: match[1]!.toUpperCase(), port: Number(match[2]) });
  }
  // 展开写法：`- protocol: TCP` 换行 `  port: 443`
  for (const match of block.matchAll(/-\s*protocol:\s*(\w+)\s*\n\s*port:\s*(\d+)/g)) {
    out.push({ protocol: match[1]!.toUpperCase(), port: Number(match[2]) });
  }
  return out;
}

describe('k8s/02-sandbox-netpol.yaml', () => {
  it('公网 egress 规则里有 ports，且恰好是 TCP 80 / 443', () => {
    const block = publicEgressBlock(netpolRaw);
    expect(block, '找不到 cidr: 0.0.0.0/0 那一条公网 egress 规则').not.toBeNull();
    const ports = portsIn(block!);
    expect(ports).toEqual([
      { protocol: 'TCP', port: 80 },
      { protocol: 'TCP', port: 443 },
    ]);
  });

  it('公网 egress 规则不能是「没有 ports 的全放行」', () => {
    const block = publicEgressBlock(netpolRaw)!;
    // ports: 出现且下面有内容 —— 这是最关键的一条：删掉 ports 段就等于放开所有端口
    expect(block).toMatch(/^\s*ports:\s*$/m);
    expect(portsIn(block).length).toBeGreaterThan(0);
  });

  it('DNS 规则仍是 UDP/TCP 53 到 kube-dns（没被端口白名单误伤）', () => {
    const dns = netpolRaw.slice(netpolRaw.indexOf('kube-dns'));
    const head = dns.slice(0, dns.indexOf('cidr: 0.0.0.0/0'));
    expect(head).toContain('{ protocol: UDP, port: 53 }');
    expect(head).toContain('{ protocol: TCP, port: 53 }');
  });

  it('HOST_PUBLIC_IP 占位符还在，且每个出现处都是 /32 形状（sed 替换串才能对上）', () => {
    expect(netpolRaw).toContain('- HOST_PUBLIC_IP/32');
    // 逐个检查：每个 HOST_PUBLIC_IP 后面必须紧跟 "/32"（否则 sed 的替换串 HOST_PUBLIC_IP/32 会对不上）
    const occurrences = [...netpolRaw.matchAll(/HOST_PUBLIC_IP([^\n]*)/g)];
    expect(occurrences.length).toBeGreaterThan(0);
    for (const match of occurrences) {
      expect(match[1]?.startsWith('/32'), `这一处不是 /32：HOST_PUBLIC_IP${match[1]}`).toBe(true);
    }
  });

  it('没有出现 SSH / SMTP / RDP 这些被滥用的端口', () => {
    for (const port of ['22', '25', '465', '587', '3389']) {
      expect(netpolRaw, `netpol 里不该出现端口 ${port}`).not.toMatch(new RegExp(`port:\\s*${port}\\b`));
    }
  });
});

describe('charts/fcloud/templates/sandbox.yaml', () => {
  it('公网 egress 规则里有 ports，且恰好是 TCP 80 / 443', () => {
    const block = publicEgressBlock(chartTpl);
    expect(block, 'chart 模板里找不到 cidr: 0.0.0.0/0 那一条公网 egress 规则').not.toBeNull();
    const ports = portsIn(block!);
    expect(ports).toEqual([
      { protocol: 'TCP', port: 80 },
      { protocol: 'TCP', port: 443 },
    ]);
  });

  it('公网 egress 规则不能是「没有 ports 的全放行」', () => {
    const block = publicEgressBlock(chartTpl)!;
    expect(block).toMatch(/^\s*ports:\s*$/m);
    expect(portsIn(block).length).toBeGreaterThan(0);
  });

  it('egressDenyExtra 的模板循环还在，且排在 except 列表里（不在 ports 里）', () => {
    const block = publicEgressBlock(chartTpl)!;
    expect(block).toContain('{{- range .Values.sandbox.egressDenyExtra }}');
    expect(block).toContain('{{- end }}');
    // 循环必须在 ports: 之前（它属于 ipBlock.except，不属于端口白名单）
    expect(block.indexOf('egressDenyExtra')).toBeLessThan(block.indexOf('ports:'));
  });

  it('DNS 规则仍是 UDP/TCP 53 到 kube-dns', () => {
    const dns = chartTpl.slice(chartTpl.indexOf('k8s-app: kube-dns'));
    const head = dns.slice(0, dns.indexOf('cidr: 0.0.0.0/0'));
    expect(head).toContain('{ protocol: UDP, port: 53 }');
    expect(head).toContain('{ protocol: TCP, port: 53 }');
  });

  it('没有出现 SSH / SMTP / RDP 这些被滥用的端口', () => {
    for (const port of ['22', '25', '465', '587', '3389']) {
      expect(chartTpl, `chart 模板里不该出现端口 ${port}`).not.toMatch(new RegExp(`port:\\s*${port}\\b`));
    }
  });
});

describe('两份清单必须同一套出站规则', () => {
  it('公网 egress 的端口集合完全一致（改一处忘了另一处会红）', () => {
    const a = portsIn(publicEgressBlock(netpolRaw)!);
    const b = portsIn(publicEgressBlock(chartTpl)!);
    expect(a).toEqual(b);
  });

  it('k8s 清单与 chart 模板的默认禁止网段一致', () => {
    // egressDenyExtra 是额外项，默认空；这五个网段是两边都写死的
    for (const cidr of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '127.0.0.0/8']) {
      expect(netpolRaw, `k8s 清单缺 ${cidr}`).toContain(`- ${cidr}`);
      expect(chartTpl, `chart 模板缺 ${cidr}`).toContain(`- ${cidr}`);
    }
  });
});
