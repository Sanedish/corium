"""HTTP adapter for the optional visual editor. Authentication is enforced by the main handler."""
import os

import core
import design_studio
import files


def get(handler, user, path, query):
    if user.startswith('api:'):
        raise files.FileError(403, 'the design editor requires an administrator session')
    if path == '/api/design':
        return handler.json(design_studio.state(query.get('kind', 'login')))
    if path == '/api/design/revision':
        return handler.json({'project': design_studio.revision(query.get('kind', 'login'), int(query.get('id', '0')))})
    if path == '/api/design/asset':
        name = query.get('name', '')
        content = design_studio.asset(name)
        if content is None:
            raise files.FileError(404, 'optional editor is not installed or failed integrity verification')
        content_type = {'.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8'}.get(
            os.path.splitext(name)[1], 'text/plain; charset=utf-8')
        handler.send_response(200)
        handler.send_header('Content-Type', content_type)
        handler.send_header('Content-Length', str(len(content)))
        handler.send_header('Cache-Control', 'no-store')
        handler.common_headers()
        handler.end_headers()
        handler.wfile.write(content)
        return None
    return handler.json({'error': 'not found'}, 404)


def post(user, ip, path, body):
    if user.startswith('api:'):
        raise files.FileError(403, 'the design editor requires an administrator session')
    if path == '/api/design/install':
        try:
            design_studio.install()
        except Exception as e:
            raise files.FileError(502, 'Editor installation failed (%s); check connectivity and integrity.' % type(e).__name__)
        core.audit(ip, user, 'design.install', 'GrapesJS ' + design_studio.VERSION)
        return design_studio.state(body.get('kind', 'login'))
    if path == '/api/design/uninstall':
        design_studio.uninstall()
        core.audit(ip, user, 'design.uninstall', 'GrapesJS ' + design_studio.VERSION)
        return design_studio.state(body.get('kind', 'login'))
    if path == '/api/design/save':
        kind = body.get('kind')
        result = design_studio.save(kind, body.get('project'), user, body.get('expect'))
        core.audit(ip, user, 'design.save', kind, note='revision %s' % result['draft'])
        return result
    if path == '/api/design/publish':
        result = design_studio.publish(body.get('revision'))
        core.audit(ip, user, 'design.publish', 'login', note='revision %s' % result['published'])
        return result
    if path == '/api/design/preview-login':
        return {'html': design_studio.preview_login(body.get('project'))}
    if path == '/api/design/import-html':
        return {'nodes': design_studio.import_html(body.get('html'))}
    if path == '/api/design/render':
        return {'html': design_studio.render(body.get('project'))}
    return None
