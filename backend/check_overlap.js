const axios = require('axios');
const cheerio = require('cheerio');

async function checkOverlap() {
    const sitemapUrl = 'https://frshopsbd.com/wp-sitemap-posts-product-1.xml';
    const shopUrl = 'https://frshopsbd.com/shop/';

    try {
        console.log("📡 Fetching Sitemap...");
        const sitemapResp = await axios.get(sitemapUrl);
        const sitemapProducts = sitemapResp.data.match(/<loc>(.*?)<\/loc>/g).map(m => m.replace(/<\/?loc>/g, ''));
        console.log(`✅ Sitemap products: ${sitemapProducts.length}`);

        console.log("\n📡 Fetching Category: Haor Fish (which says 26 products in UI)...");
        const catUrl = 'https://frshopsbd.com/product-category/haor-fish/';
        const resp = await axios.get(catUrl);
        const $ = cheerio.load(resp.data);

        const catProducts = [];
        $('.product a.woocommerce-LoopProduct-link').each((i, el) => {
            catProducts.push($(el).attr('href'));
        });
        console.log(`✅ Category page 1 products found: ${catProducts.length}`);

        // Check for pagination links to get more products
        const paginationLinks = [];
        $('.page-numbers a.page-numbers').each((i, el) => {
            paginationLinks.push($(el).attr('href'));
        });
        console.log(`✅ Pagination links found: ${paginationLinks.length}`);

        // Compare first product of category with sitemap
        if (catProducts.length > 0) {
            const first = catProducts[0];
            const isInside = sitemapProducts.some(p => p.includes(first) || first.includes(p));
            console.log(`\n🔍 Is category product "${first}" in sitemap? ${isInside ? 'YES' : 'NO'}`);
        }

    } catch (e) {
        console.error(e.message);
    }
}

checkOverlap();
