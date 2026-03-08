const SmartScraper = require('./hybrid_scraper_v9.5_experimental.js');

async function verifyFinalScrape() {
    console.log("🚀 Starting Final Verification for frshopsbd.com...");
    const scraper = new SmartScraper("VERIFY_FINAL");
    const url = "https://frshopsbd.com/";

    try {
        const results = await scraper.scan(url, {
            maxPages: 200, // Enough to cover all categories and pagination
            isApiSync: true,
            onProduct: (prod) => {
                // Keep progress quiet but track count
            }
        }, (update) => {
            process.stdout.write(`\r[Update] Pages: ${update.current} | Products: ${update.productCount} | Status: ${update.status}          `);
        });

        console.log(`\n\n✅ Scan Complete!`);
        console.log(`📊 Total Unique Products Found: ${results.products.length}`);

        if (results.products.length >= 90) {
            console.log("⭐ [SUCCESS] Enterprise Grade Discovery Achievement Unlocked!");
            process.exit(0);
        } else {
            console.log("❌ [FAILURE] Still missing some products. Target: ~93, Found:", results.products.length);
            process.exit(1);
        }
    } catch (e) {
        console.error("\n❌ Fatal Verification Error:", e.message);
        process.exit(1);
    }
}

verifyFinalScrape();
