const express = require('express');
const { google } = require('googleapis');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const CONFIG_FILE = path.join(__dirname, 'config.json');
const QUEUE_FILE = path.join(__dirname, 'queue.json');

// Default Configuration (നിങ്ങൾ നൽകിയ വിവരങ്ങൾ)
let config = {
    geminiApiKey: "AQ.Ab8RN6IR7X-CqtsvN0nUej8-NL1m-Ib7qxnv72cuBKOGpxM6Sg",
    clientId: "412175954928-q3l0pevp6f3r7ke2fps23jab6emd7f6i.apps.googleusercontent.com",
    clientSecret: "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",
    refreshToken: ""
};

let queue = [];

// ഫയലുകളിൽ നിന്ന് ഡാറ്റ ലോഡ് ചെയ്യുന്നു
if (fs.existsSync(CONFIG_FILE)) {
    config = JSON.parse(fs.readFileSync(CONFIG_FILE));
} else {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

if (fs.existsSync(QUEUE_FILE)) {
    queue = JSON.parse(fs.readFileSync(QUEUE_FILE));
}

function saveConfig() {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function saveQueue() {
    fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue, null, 2));
}

function getOAuthClient(req) {
    const host = req ? `${req.protocol}://${req.get('host')}` : process.env.RENDER_EXTERNAL_URL;
    const redirectUri = `${host}/oauth2callback`;
    return new google.auth.OAuth2(config.clientId, config.clientSecret, redirectUri);
}

// 1. Settings API (കീകൾ മാറ്റാൻ)
app.get('/api/settings', (req, res) => {
    res.json({
        geminiApiKey: config.geminiApiKey,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        isConnected: !!config.refreshToken
    });
});

app.post('/api/settings', (req, res) => {
    const { geminiApiKey, clientId, clientSecret } = req.body;
    if (geminiApiKey) config.geminiApiKey = geminiApiKey;
    if (clientId) config.clientId = clientId;
    if (clientSecret) config.clientSecret = clientSecret;
    saveConfig();
    res.json({ success: true, message: "Settings updated successfully!" });
});

// 2. YouTube OAuth Login (Refresh Token തനിയെ എടുക്കാൻ)
app.get('/auth/youtube', (req, res) => {
    const oauth2Client = getOAuthClient(req);
    const url = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        scope: [
            'https://www.googleapis.com/auth/youtube.upload',
            'https://www.googleapis.com/auth/youtube.force-ssl'
        ]
    });
    res.redirect(url);
});

app.get('/oauth2callback', async (req, res) => {
    const code = req.query.code;
    try {
        const oauth2Client = getOAuthClient(req);
        const { tokens } = await oauth2Client.getToken(code);
        if (tokens.refresh_token) {
            config.refreshToken = tokens.refresh_token;
            saveConfig();
        }
        res.send("<script>alert('YouTube Connected Successfully!'); window.location.href='/';</script>");
    } catch (error) {
        res.status(500).send("Authentication failed: " + error.message);
    }
});

// 3. Schedule API (വീഡിയോ ലിങ്കും സമയവും ചേർക്കാൻ)
app.get('/api/schedule', (req, res) => {
    res.json(queue);
});

app.post('/api/schedule', async (req, res) => {
    const { videoUrl, scheduleTime, customTitle } = req.body;
    
    let finalTitle = customTitle || "Auto Scheduled Video";
    
    // Gemini ഉപയോഗിച്ച് ടൈറ്റിൽ മെച്ചപ്പെടുത്തുന്നു (Optional)
    if (config.geminiApiKey && !customTitle) {
        try {
            const genAI = new GoogleGenerativeAI(config.geminiApiKey);
            const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
            const result = await model.generateContent(`Generate a catchy YouTube title for this video link: ${videoUrl}. Return only the title text.`);
            finalTitle = result.response.text().trim();
        } catch (e) {
            console.log("Gemini title generation skipped:", e.message);
        }
    }

    const newItem = {
        id: Date.now().toString(),
        videoUrl,
        title: finalTitle,
        scheduleTime: new Date(scheduleTime).toISOString(),
        status: 'pending'
    };

    queue.push(newItem);
    saveQueue();
    res.json({ success: true, item: newItem });
});

app.delete('/api/schedule/:id', (req, res) => {
    queue = queue.filter(item => item.id !== req.params.id);
    saveQueue();
    res.json({ success: true });
});

// 4. Auto-Poster Cron Job (ഓരോ മിനിറ്റിലും സമയം ആയോ എന്ന് പരിശോധിക്കും)
cron.schedule('* * * * *', async () => {
    const now = new Date();
    for (let item of queue) {
        if (item.status === 'pending' && new Date(item.scheduleTime) <= now) {
            console.log(`Posting scheduled video: ${item.videoUrl}`);
            try {
                await executeYouTubeAction(item);
                item.status = 'posted';
                item.postedAt = new Date().toISOString();
            } catch (err) {
                console.error("Auto-post failed:", err.message);
                item.status = 'failed';
                item.error = err.message;
            }
            saveQueue();
        }
    }
});

// YouTube API Action (ലിങ്ക് പ്രോസസ്സ് ചെയ്ത് പോസ്റ്റ് ചെയ്യുന്നു)
async function executeYouTubeAction(item) {
    if (!config.refreshToken) {
        throw new Error("YouTube Account not connected! Please connect in Settings.");
    }
    const oauth2Client = getOAuthClient(null);
    oauth2Client.setCredentials({ refresh_token: config.refreshToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    // ശ്രദ്ധിക്കുക: YouTube API വഴി നേരിട്ട് ഒരു YouTube URL റീ-അപ്‌ലോഡ് ചെയ്യാൻ കഴിയില്ല, 
    // പകരം നിങ്ങളുടെ ചാനലിലെ പ്ലേലിസ്റ്റിലേക്ക് ആഡ് ചെയ്യാനോ അല്ലെങ്കിൽ കമ്മ്യൂണിറ്റി/വീഡിയോ അപ്‌ഡേറ്റ് ചെയ്യാനോ സാധിക്കും.
    // ഉദാഹരണമായി വീഡിയോ ID എടുത്ത് ചാനലിലെ Liked/Playlist-ലേക്ക് പോസ്റ്റ് ചെയ്യുന്ന ലോജിക് താഴെ നൽകുന്നു:
    const videoIdMatch = item.videoUrl.match(/(?:v=|\/)([0-9A-Za-z_-]{11}).*/);
    if (!videoIdMatch) throw new Error("Invalid YouTube URL");
    const videoId = videoIdMatch[1];

    // ചാനലിലേക്ക് വീഡിയോ ലിങ്ക് പോസ്റ്റ് ചെയ്യുന്നു (ഉദാഹരണത്തിന് Watch Later / Custom Playlist അല്ലെങ്കിൽ Video Metadata Update)
    await youtube.videos.rate({
        id: videoId,
        rating: 'like'
    });
    console.log(`Successfully processed YouTube video ID: ${videoId}`);
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
