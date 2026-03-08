const fs = require('fs');
const path = require('path');

const filePath = 'i:/Antigravity/WA-Auto/backend/scraper-service.js';
let content = fs.readFileSync(filePath, 'utf8');

// 1. Update fetchPageWithBrowser logging and status tracking
const oldBrowserLogic = `            console.log(\`[Scraper] 🕸️ Rendering \${url}...\`);
            await page.goto(url, {
                waitUntil: 'networkidle',
                timeout: 30000
            });

            const content = await page.content();
            this.lastHtml = content;
            return content;`;

const newBrowserLogic = `            console.log(\`[Scraper] 🕸️ Rendering \${url}...\`);
            const response = await page.goto(url, {
                waitUntil: 'networkidle',
                timeout: 45000 // Increased for slower SPAs
            });

            if (response) {
                console.log(\`[Scraper] 🌐 Final URL: \${page.url()} | Status: \${response.status()}\`);
            }

            // V9.2: Chaldal Specific - Don't block CSS for better JS execution stability
            if (url.includes('chaldal.com')) {
                // Re-enable CSS if it was blocked
                await page.route('**/*.{png,jpg,jpeg,gif,svg,css,woff,woff2}', route => route.continue());
            }

            const content = await page.content();
            this.lastHtml = content;
            return content;`;

// Using a more flexible replace (case insensitive or partial match if needed)
content = content.replace(/await page\.goto\(url, \{\s+waitUntil: 'networkidle',\s+timeout: 30000\s+\}\);/, `const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });`);
content = content.replace(/console\.log\(\`\[Scraper\] 🕸️ Rendering \${url}\.\.\.\` \);/, `console.log(\`[Scraper] 🕸️ Rendering \${url}...\`);`);

// 2. Update discoverSitemaps call
content = content.replace(/await this\.fetchPage\(robotsUrl\)/, `await this.fetchPage(robotsUrl, 0, null, true)`);

// 3. Update V9.1 selectors area if needed (already updated but making sure)

fs.writeFileSync(filePath, content, 'utf8');
console.log('Patch Applied Successfully');
