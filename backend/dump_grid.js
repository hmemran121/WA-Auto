const axios = require('axios');
const cheerio = require('cheerio');

async function dumpGrid() {
    const url = "https://frshopsbd.com/";
    try {
        const resp = await axios.get(url, { timeout: 10000 });
        const $ = cheerio.load(resp.data);
        const item = $('.product').first();
        console.log("--- GRID ITEM HTML ---");
        console.log(item.html());
    } catch (e) {
        console.error(e.message);
    }
}
dumpGrid();
