const axios = require('axios');

async function checkIndex() {
    const url = "https://frshopsbd.com/wp-sitemap.xml";
    try {
        const resp = await axios.get(url);
        console.log("--- SITEMAP INDEX ---");
        console.log(resp.data);
    } catch (e) {
        console.error(e.message);
    }
}
checkIndex();
