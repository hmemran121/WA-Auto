const SmartScraper = require('./scraper-service');
const fs = require('fs');

async function diagFrshops() {
    console.log("🔍 Diagnosing frshopsbd.com extraction...");
    const scraper = new SmartScraper("DIAG_FRSHOPS");
    const url = "https://frshopsbd.com/";

    try {
        const results = await scraper.scan(url, {
            maxPages: 1,
            strictSinglePage: true
        }, (update) => {
            console.log(`[Update] Status: ${update.status} | Products: ${update.productCount}`);
        });

        console.log(`\n✅ Scan complete. Total products in results: ${results.products.length}`);

        if (scraper.lastHtml) {
            fs.writeFileSync('frshops_diag.html', scraper.lastHtml);
            console.log("💾 Saved last HTML to frshops_diag.html");
        }

        // Check for common WooCommerce selectors
        const cheerio = require('cheerio');
        const $ = cheerio.load(scraper.lastHtml || "");
        const productsMatch = $('.product').length;
        const woodmartMatch = $('.woodmart-product').length;
        const entryMatch = $('.entry-product').length;

        console.log(`\nDOM Analysis (Raw HTML):`);
        console.log(`- .product matches: ${productsMatch}`);
        console.log(`- .woodmart-product matches: ${woodmartMatch}`);
        console.log(`- .entry-product matches: ${entryMatch}`);

        process.exit(0);
    } catch (e) {
        console.error("❌ Diagnostic failed:", e.message);
        process.exit(1);
    }
}

diagFrshops();
