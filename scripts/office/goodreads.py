"""Finds each book's Goodreads page and its cover image, and checks the title on the page."""
import html, json, re, sys, time, urllib.parse, urllib.request

UA = {'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36', 'Accept-Language': 'en-GB,en;q=0.9'}
BOOKS = [
    ('zero-to-one', 'Zero to One', 'Peter Thiel', '18050143'),
    ('elon-musk', 'Elon Musk', 'Ashlee Vance', '22543496'),
    ('sapiens', 'Sapiens', 'Yuval Noah Harari', '23692271'),
    ('steve-jobs', 'Steve Jobs', 'Walter Isaacson', '11084145'),
    ('project-hail-mary', 'Project Hail Mary', 'Andy Weir', '54493401'),
    ('mythos', 'Mythos', 'Stephen Fry', '35074096'),
    ('malcolm-x', 'The Autobiography of Malcolm X', 'Malcolm X', '92057'),
    ('hatchet', 'Hatchet', 'Gary Paulsen', '50'),
    ('shadow-of-the-minotaur', 'Shadow of the Minotaur', 'Alan Gibbons', None),
    ('cant-hurt-me', "Can't Hurt Me", 'David Goggins', '41721428'),
    ('mans-search-for-meaning', "Man's Search for Meaning", 'Viktor E. Frankl', '4069'),
    ('leviathan-wakes', 'Leviathan Wakes', 'James S. A. Corey', '8855321'),
    ('the-last-wish', 'The Last Wish', 'Andrzej Sapkowski', '1128434'),
    ('dungeon-crawler-carl', 'Dungeon Crawler Carl', 'Matt Dinniman', '56791389'),
]

def get(url, binary=False, tries=3):
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
                data = r.read()
                return data if binary else data.decode('utf-8', 'replace')
        except Exception as e:
            err = e; time.sleep(2 * (i + 1))
    raise err

def meta(page, prop):
    m = re.search(r'<meta[^>]+property=["\']%s["\'][^>]+content=["\']([^"\']*)' % re.escape(prop), page) or re.search(r'<meta[^>]+content=["\']([^"\']*)["\'][^>]+property=["\']%s["\']' % re.escape(prop), page)
    return html.unescape(m.group(1)) if m else None

def norm(s): return re.sub(r'[^a-z0-9]+', ' ', s.lower()).strip()

def search(title, author):
    page = get('https://www.goodreads.com/search?q=' + urllib.parse.quote_plus(f'{title} {author}'))
    m = re.search(r'href="/book/show/(\d+)[^"]*"[^>]*class="bookTitle"', page) or re.search(r'class="bookTitle"[^>]*href="/book/show/(\d+)', page) or re.search(r'/book/show/(\d+)', page)
    return m.group(1) if m else None

out = []
for slug, title, author, guess in BOOKS:
    row = {'slug': slug, 'title': title, 'author': author}
    for attempt, bid in enumerate([guess, None]):
        try:
            if bid is None:
                bid = search(title, author)
                if not bid: continue
            page = get(f'https://www.goodreads.com/book/show/{bid}')
            t = meta(page, 'og:title') or ''
            if norm(title).split()[0] not in norm(t) or norm(title) not in norm(t):
                row['rejected'] = row.get('rejected', []) + [f'{bid}: {t[:60]}']
                continue
            img = meta(page, 'og:image')
            canon = meta(page, 'og:url') or f'https://www.goodreads.com/book/show/{bid}'
            row.update({'goodreads': canon.split('?')[0], 'page_title': t, 'image': img})
            if img:
                data = get(img, binary=True)
                ext = '.png' if data[:4] == b'\x89PNG' else '.jpg'
                open(f'covers-hi/{slug}{ext}', 'wb').write(data)
                row['cover_file'] = f'covers-hi/{slug}{ext}'; row['bytes'] = len(data)
            break
        except Exception as e:
            row['error'] = str(e)[:120]
    out.append(row)
    print(slug, '|', row.get('page_title', 'NOT FOUND')[:70], '|', row.get('goodreads', '-'), '|', row.get('bytes', 0), row.get('rejected', ''), row.get('error', ''))
    time.sleep(1.2)
json.dump(out, open('goodreads.json', 'w'), indent=1)
