const SmartScraper = require('./scraper-service');

async function verifyChaldal() {
    console.log("🚀 Starting V9.0 Verification for Chaldal.com...");
    const scraper = new SmartScraper("VERIFY_V9_CHALDAL");

    // Test on a specific category that was failing before
    const categoryUrl = "https://chaldal.com/fresh-fruit";

    try {
        const results = await scraper.scan(categoryUrl, {
            maxPages: 2,
            strictSinglePage: false
        }, async (update) => {
            console.log(`[Update] Status: ${update.status} | Products: ${update.productCount}`);
            // Diagnostic: Save HTML of the first page
            if (!this.htmlSaved && scraper.lastHtml) {
                require('fs').writeFileSync('chaldal_rendered.html', scraper.lastHtml);
                this.htmlSaved = true;
                console.log("💾 Rendered HTML saved to chaldal_rendered.html");
            }
        });

        console.log("\n✅ Verification Finished!");
        console.log(`Total Products Extracted: ${results.products.length}`);

        if (results.products.length > 0) {
            console.log("Sample Product:", results.products[0].name, "-", results.products[0].price);
            process.exit(0);
        } else {
            console.log("❌ Failed to extract any products. Hybrid Engine might need tuning.");
            process.exit(1);
        }
    } catch (e) {
        console.error("❌ Fatal Error during verification:", e.message);
        process.exit(1);
    }
}

verifyChaldal();
