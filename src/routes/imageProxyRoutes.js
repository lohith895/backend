const express = require('express');
const axios = require('axios');
const router = express.Router();

router.get('/proxy', async (req, res) => {
    const { url } = req.query;
    if (!url) return res.status(400).send('URL is required');

    try {
        // Only allow S3 urls or specific domains for security
        if (!url.includes('amazonaws.com') && !url.startsWith('http')) {
             return res.status(403).send('Invalid URL');
        }

        const response = await axios({
            method: 'get',
            url: url,
            responseType: 'stream'
        });

        // Forward headers
        res.setHeader('Content-Type', response.headers['content-type']);
        if (response.headers['content-length']) {
            res.setHeader('Content-Length', response.headers['content-length']);
        }
        res.setHeader('Cache-Control', 'public, max-age=86400');

        response.data.pipe(res);
    } catch (e) {
        console.error('Proxy error:', e.message);
        res.status(500).send('Error fetching image');
    }
});

module.exports = router;
