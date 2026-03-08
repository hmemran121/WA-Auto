const axios = require('axios');
const cheerio = require('cheerio');

async function checkTotalCount() {
    const url = "https://frshopsbd.com/shop/";
    try {
        const resp = await axios.get(url, { timeout: 10000 });
        const $ = cheerio.load(resp.data);
        const countText = $('.woocommerce-result-count').text().trim();
        console.log(`--- SHOP TOTAL COUNT ---`);
        console.log(`Stated: ${countText}`);
    } catch (e) {
        console.error(e.message);
    }
}
checkTotalCount();
