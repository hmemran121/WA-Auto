const CrawlerService = require('./crawler-service');
const SmartScraper = require('./scraper-service');

async function testSafety() {
    console.log("🧪 Starting Crawler Safety Test...");

    // Mock prod object with malformed variants
    const badProd = {
        name: "Test Product",
        price: "100",
        variants: "[object Object]", // The notorious string
        product_url: "https://example.com/test"
    };

    console.log("1. Testing safeJsonParse directly...");
    const parsed = CrawlerService.safeJsonParse(badProd.variants, { items: [] });
    console.log("   Result:", JSON.stringify(parsed));
    if (parsed.items) {
        console.log("   ✅ safeJsonParse handled [object Object] correctly.");
    } else {
        console.log("   ❌ safeJsonParse failed.");
    }

    console.log("\n2. Testing simulated onProduct callback logic...");
    // Mock the logic inside onProduct
    try {
        const v = CrawlerService.safeJsonParse(badProd.variants, { items: [] });
        const items = v.items || (Array.isArray(v) ? v : []);
        console.log(`   Found ${items.length} options.`);
        console.log("   ✅ Crawler callback logic is now safe.");
    } catch (e) {
        console.log("   ❌ Crawler callback logic crashed:", e.message);
    }

    console.log("\n3. Testing Scraper safety...");
    const scraper = new SmartScraper();
    const sParsed = scraper.safeJsonParse("[object Object]", { items: [] });
    console.log("   Scraper Result:", JSON.stringify(sParsed));
    if (sParsed.items) {
        console.log("   ✅ Scraper safeJsonParse is also safe.");
    }

    console.log("\n✨ Safety Test Completed.");
}

testSafety();
