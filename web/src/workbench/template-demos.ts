// Only link to demos shipped with this version of the workbench.
//
// 网页 / PPT 的演示是静态站点目录（/templates/<id>/，新窗口打开）；
// 视频模板（issue #79）的演示是一段真实渲染的 mp4（/templates/<id>.mp4，用 <video controls> 播）；
// 第三方免费模板（置顶 8 个）的演示页由我们自己实现，和工作台一起放进 web 静态资源；
// 卡片用 template.demoUrl 指向同域 `/templates/<id>/`，新窗口打开。
export const TEMPLATE_DEMOS = new Set([
  'cafe-warm', 'saas-swiss', 'ai-launch', 'portfolio-brutal',
  'devtool-terminal', 'dashboard-data', 'blog-glass', 'app-glass',
  'event-playful', 'firm-paper', 'shop-swiss', 'explainer-cinema',
  'deck-report', 'deck-pitch', 'deck-lesson', 'deck-launch',
  'deck-data-review', 'deck-onboarding', 'deck-brand', 'deck-quarterly-plan',
]);

/** 视频模板：演示片就是这段 mp4 本身，封面是同一 id 的 webp（取中间一帧）。 */
export const TEMPLATE_VIDEO_DEMOS = new Set([
  'video-promo-vertical', 'video-intro-title', 'video-data-story', 'video-explainer',
  'video-feature-tour', 'video-testimonial', 'video-map-route', 'video-countdown-launch',
]);

/** 视频演示的地址：直接指向文件，交给 <video src>，不经过播放页或 iframe。 */
export const videoDemoSrc = (id: string): string => `/templates/${id}.mp4`;
