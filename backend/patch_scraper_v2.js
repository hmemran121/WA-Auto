const fs = require('fs');
const filePath = 'i:/Antigravity/WA-Auto/backend/scraper-service.js';
let content = fs.readFileSync(filePath, 'utf8');

// 1. Update fetchPageWithBrowser to accept and respect isUtility
content = content.replace(/async fetchPageWithBrowser\(url, lastScraped = null\) \{/, `async fetchPageWithBrowser(url, lastScraped = null, isUtility = false) {`);
content = content.replace(/this\.lastHtml = content;/, `if (!isUtility) this.lastHtml = content;`);

// 2. Ensure fetchPage passes isUtility to fetchPageWithBrowser in both places
// Place 1: Standard entry
content = content.replace(/return this\.fetchPageWithBrowser\(url, lastScraped\);/g, `return this.fetchPageWithBrowser(url, lastScraped, isUtility);`);
// Place 2: Fallback (403/404) -- This one is tricky if it's already updated, so I'll use a more specific regex
content = content.replace(/return this\.fetchPageWithBrowser\(url, lastScraped\);/, `return this.fetchPageWithBrowser(url, lastScraped, isUtility);`);

fs.writeFileSync(filePath, content, 'utf8');
console.log('Patch Applied Successfully');
