// 测试默认按中文浏览器跑（3.6.0 起没选过语言时按浏览器语言判断，jsdom 默认 en-US）。
// 需要测英文的用例自己 mock navigator.languages 或写 localStorage('fcloud-lang')。
Object.defineProperty(window.navigator, 'languages', { value: ['zh-CN'], configurable: true });
Object.defineProperty(window.navigator, 'language', { value: 'zh-CN', configurable: true });
