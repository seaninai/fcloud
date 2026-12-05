import type { ReactNode } from 'react';
import { Container, SiteHeader } from './SiteHeader.js';

/**
 * 登录 / 注册共用的页面骨架（issue #34）。
 *
 * 手机优先：375px 下单列——产品说明在上、表单在下；宽屏把说明挪到左侧，
 * 表单右侧固定 ~380px。说明文案与首页一致（"说一句话，得到一个验收过的网站"）。
 */
export function AuthLayout({
  eyebrow,
  headline,
  blurb,
  form,
  headerRight,
}: {
  eyebrow: string;
  headline: ReactNode;
  blurb: string;
  form: ReactNode;
  headerRight?: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex min-h-full flex-col">
      <SiteHeader right={headerRight} />
      <main className="flex-1">
        <Container className="py-10 sm:py-16 lg:py-24">
          <div className="flex flex-col gap-10 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)] lg:items-start lg:gap-20">
            {/* 产品说明：手机在上，桌面在左 */}
            <div className="max-w-xl">
              <p className="eyebrow-gold">{eyebrow}</p>
              <h1 className="title-display mt-3 text-[clamp(1.75rem,6vw,2.75rem)] text-fg">{headline}</h1>
              <p className="mt-4 text-[15px] leading-relaxed text-fg-muted sm:text-base">{blurb}</p>
              <ul className="mt-6 hidden flex-col gap-2.5 text-[13.5px] text-fg-muted sm:flex">
                <li className="flex items-baseline gap-2.5">
                  <span aria-hidden className="h-1.5 w-1.5 shrink-0 translate-y-[-2px] rounded-full bg-gold" />
                  每个任务一个隔离沙箱，用完即删
                </li>
                <li className="flex items-baseline gap-2.5">
                  <span aria-hidden className="h-1.5 w-1.5 shrink-0 translate-y-[-2px] rounded-full bg-gold" />
                  交付前自己打开页面逐项验收，通过了才给链接
                </li>
                <li className="flex items-baseline gap-2.5">
                  <span aria-hidden className="h-1.5 w-1.5 shrink-0 translate-y-[-2px] rounded-full bg-jade" />
                  没通过自动重来，一个任务最多跑三次
                </li>
              </ul>
            </div>

            {/* 表单卡片：发丝描边，不用重阴影 */}
            <div className="w-full rounded-2xl border border-line bg-surface p-5 sm:p-6">{form}</div>
          </div>
        </Container>
      </main>
    </div>
  );
}
