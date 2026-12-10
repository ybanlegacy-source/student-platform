const express = require('express');
const path = require('path');
require('./db');
const { loadStudent } = require('./lib/student-auth');

const app = express();
const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Serve CSS, JS, images from the "public" folder
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/katex', express.static(path.join(__dirname, 'node_modules', 'katex', 'dist')));
app.use(loadStudent);

// Staff dashboard
app.use('/admin', require('./routes/admin'));

// Student side
app.get('/', (req, res) => {
  res.render('index');
});

app.get('/what-do-you-need', (req, res) => {
  res.render('what-do-you-need');
});

app.use(require('./routes/student'));
app.use(require('./routes/account'));
app.use(require('./routes/library'));
app.use(require('./routes/checkout'));
app.use(require('./routes/practice'));
app.use(require('./routes/settings'));

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});