const SmartScraper = require('./scraper-service');
const cheerio = require('cheerio');
const axios = require('axios');

async function test() {
    const url = 'https://turaag.com/products/haya-modest-series-2-joggers';
    const scraper = new SmartScraper();
    
    console.log('--- FETCHING PAGE ---');
    const html = await scraper.fetchPage(url);
    if (!html) {
        console.error('Failed to fetch page');
        return;
    }
    
    const $ = cheerio.load(html);
    
    console.log('--- RUNNING INTELLIGENT EXTRACTION ---');
    // Mocking the scan behavior for a single page
    scraper.baseUrl = 'https://turaag.com';
    scraper.domain = 'turaag.com';
    
    // Call the internal extraction method
    await scraper.extractProducts($, url);
    
    const product = scraper.data.products[0];
    
    if (product) {
        console.log('\n--- VERIFICATION RESULTS ---');
        console.log('Product Name:', product.name);
        console.log('\n[Quick Overview (description)]:\n', product.description || '(EMPTY - Correct if no short desc exists)');
        console.log('\n[Technical Attributes]:\n', product.technical_attributes);
        console.log('\n[Full Description (first 200 chars)]:\n', product.full_description.substring(0, 200));
        
        // Check for overlap
        const longDesc = product.full_description.toLowerCase();
        const techAttrs = (product.technical_attributes || '').toLowerCase();
        
        const overlapCount = techAttrs.split(' | ').filter(attr => {
            if (attr.length < 20) return false;
            return longDesc.includes(attr.substring(0, 50));
        }).length;
        
        console.log('\nOverlap Count (Tech Attrs found in Description):', overlapCount);
        
        if (overlapCount > 0) {
            console.log('?? WARNING: Redundancy detected!');
        } else {
            console.log('?? SUCCESS: No major redundancy detected in Technical Attributes.');
        }
        
        if (product.description && longDesc.includes(product.description.toLowerCase())) {
             console.log('?? INFO: Quick Overview is a subset of Full Description (expected if short desc is nested).');
        }
    } else {
        console.error('No product extracted');
    }
}

test();
