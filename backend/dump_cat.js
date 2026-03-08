const axios = require('axios');
const cheerio = require('cheerio');

async function dumpCategory() {
    const url = "https://frshopsbd.com/product-category/haor-fish/";
    try {
        const resp = await axios.get(url, { timeout: 10000 });
        const $ = cheerio.load(resp.data);
        const products = $('.product');
        console.log(`--- CATEGORY HTML (${url}) ---`);
        console.log(`Products found with .product: ${products.length}`);
        if (products.length > 0) {
            console.log("FIRST PRODUCT HTML:");
            console.log(products.first().html());
        } else {
            console.log("BODY HTML PREVIEW (first 1000 chars):");
            console.log($('body').html().substring(0, 1000));
        }
    } catch (e) {
        console.error(e.message);
    }
}
dumpCategory();
