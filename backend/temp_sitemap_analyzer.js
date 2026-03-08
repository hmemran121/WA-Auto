const axios = require('axios');
const cheerio = require('cheerio');

async function analyzeCategories() {
    const categorySitemap = 'https://frshopsbd.com/wp-sitemap-taxonomies-product_cat-1.xml';

    try {
        console.log(`📡 Fetching category sitemap...`);
        const sitemapResp = await axios.get(categorySitemap, { timeout: 10000 });
        const categories = sitemapResp.data.match(/<loc>(.*?)<\/loc>/g).map(m => m.replace(/<\/?loc>/g, ''));

        console.log(`✅ Found ${categories.length} categories.`);

        let allProductsFound = new Set();

        for (const catUrl of categories) {
            console.log(`\n🔍 Checking Category: ${catUrl}`);
            const resp = await axios.get(catUrl, { timeout: 10000 });
            const $ = cheerio.load(resp.data);

            // Check for "Showing 1-X of Y results"
            const resultText = $('.woocommerce-result-count').text().trim();
            console.log(`   Count Text: ${resultText || 'NOT FOUND'}`);

            // Find products on this page
            const productsOnPage = [];
            $('.product a.woocommerce-LoopProduct-link').each((i, el) => {
                productsOnPage.push($(el).attr('href'));
            });
            console.log(`   Products on first page: ${productsOnPage.length}`);

            productsOnPage.forEach(p => allProductsFound.add(p));

            // Check for pagination
            const pages = $('.page-numbers li').length;
            if (pages > 0) {
                console.log(`   Pagination detected: ${pages} entries in pager`);
            }
        }

        console.log(`\n================================`);
        console.log(`Total Unique Products found across Categories: ${allProductsFound.size}`);
        console.log(`================================`);

    } catch (e) {
        console.error(`❌ Error: ${e.message}`);
    }
}

analyzeCategories();
