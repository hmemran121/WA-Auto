const fs = require('fs');
const filePath = 'i:/Antigravity/WA-Auto/backend/scraper-service.js';
let content = fs.readFileSync(filePath, 'utf8');

// 1. Fix fetchPage retry bug (propagate isUtility)
content = content.replace(/return this\.fetchPage\(url, retryCount \+ 1, lastScraped\);/g, `return this.fetchPage(url, retryCount + 1, lastScraped, isUtility);`);

// 2. Ensure discoverSitemaps calls pass isUtility: true
// (Assuming discoverSitemaps is around 635 in my previous edit attempt, let's just do a global replace for the common calls if found)
content = content.replace(/await this\.fetchPage\(robotsUrl\);/g, `await this.fetchPage(robotsUrl, 0, null, true);`);
content = content.replace(/await this\.fetchPage\(smapUrl\);/g, `await this.fetchPage(smapUrl, 0, null, true);`);

fs.writeFileSync(filePath, content, 'utf8');
console.log('Patch V9.2 Applied Successfully');
