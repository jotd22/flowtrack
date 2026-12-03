# Builds both versions from the same source files:
#   index.html                  -> GitHub Pages website (scripts as files, talks to the FLOWTRACK API)
#   dist/claude-artifact.html   -> single-file Claude artifact (scripts inlined)
import shutil, json, os
os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
os.makedirs('dist', exist_ok=True)
shell = open('tools/shell.html').read()
art = shell
for k, f in [('PARSER', 'parser.js'), ('CORE', 'core.js'), ('UI', 'ui.js')]:
    art = art.replace('/*' + k + '*/', open(f).read().replace('</script', '<\\/script'))
open('dist/claude-artifact.html', 'w').write(art)

web = shell
web = web.replace('<script>/*PARSER*/</script>', '<script>window.FT_WEB = ' + json.dumps({
    'api': 'https://baupteqnoydfgxpdfjtu.supabase.co/functions/v1/flowtrack-api'}) + ';</script>\n<script src="parser.js"></script>')
web = web.replace('<script>/*CORE*/</script>', '<script src="core.js"></script>')
web = web.replace('<script>/*UI*/</script>', '<script src="ui.js"></script>')
web = web.replace('<title>FLOWTRACK</title>', '<title>FLOWTRACK</title>\n<link rel="manifest" href="manifest.webmanifest">\n<link rel="apple-touch-icon" href="apple-touch-icon.png">\n<link rel="icon" href="icon-192.png">\n<meta name="apple-mobile-web-app-title" content="FLOWTRACK">\n<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">')
open('index.html', 'w').write(web)
json.dump({'name': 'FLOWTRACK', 'short_name': 'FLOWTRACK', 'start_url': './', 'display': 'standalone', 'background_color': '#101418', 'theme_color': '#101418',
           'icons': [{'src': 'icon-192.png', 'sizes': '192x192', 'type': 'image/png'}, {'src': 'icon-512.png', 'sizes': '512x512', 'type': 'image/png'}]},
          open('manifest.webmanifest', 'w'), indent=1)
print('built index.html (website) and dist/claude-artifact.html')
