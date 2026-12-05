// Only link to demos shipped with this version of the workbench.
//
// 网页 / PPT 的演示是静态站点目录（/templates/<id>/，新窗口打开）；
// 视频模板（issue #79）的演示是一段真实渲染的 mp4（/templates/<id>.mp4，用 <video controls> 播）。
export const TEMPLATE_DEMOS = new Set([
  'cafe-warm', 'saas-swiss', 'ai-launch', 'portfolio-brutal',
  'devtool-terminal', 'dashboard-data', 'blog-glass', 'app-glass',
  'event-playful', 'firm-paper', 'shop-swiss', 'explainer-cinema',
  'deck-report', 'deck-pitch', 'deck-lesson', 'deck-launch',
]);

/** 视频模板：演示片就是这段 mp4 本身，封面是同一 id 的 webp（取中间一帧）。 */
export const TEMPLATE_VIDEO_DEMOS = new Set([
  'video-promo-vertical', 'video-intro-title', 'video-data-story', 'video-explainer',
]);

/** 有真实素材（截图或影片）的模板才显示真实缩略图 / 「看演示」。 */
export const hasDemoMedia = (id: string): boolean => TEMPLATE_DEMOS.has(id) || TEMPLATE_VIDEO_DEMOS.has(id);

/** 视频演示的地址：直接指向文件，交给 <video src>，不经过播放页或 iframe。 */
export const videoDemoSrc = (id: string): string => `/templates/${id}.mp4`;
