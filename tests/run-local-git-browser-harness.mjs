import { chromium } from '@playwright/test';

const address = process.argv[2] || 'http://127.0.0.1:4173/local-git-browser-harness.html?service=http%3A%2F%2F127.0.0.1%3A4180';
const browser = await chromium.launch({
  channel: process.env.CI ? undefined : 'chrome',
  headless: true,
  args: ['--disable-gpu', '--disable-gpu-compositing', '--use-angle=swiftshader'],
});

try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => process.stderr.write(`${error.message}\n`));
  await page.goto(address, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const output = document.querySelector('#result')?.textContent || '';
    try { return typeof JSON.parse(output).ok === 'boolean'; }
    catch { return false; }
  }, undefined, { timeout: 45_000 });
  const report = JSON.parse((await page.locator('#result').textContent()) || '{}');
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.ok) throw new Error(`${report.stage || '本地 Git 浏览器测试'}：${report.message || '测试失败'}`);
} finally {
  await browser.close();
}
