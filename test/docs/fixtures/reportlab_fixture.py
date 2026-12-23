import json, re, sys
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet
from reportlab.lib.enums import TA_JUSTIFY
from reportlab.platypus import SimpleDocTemplate, Paragraph

essay = json.load(open(sys.argv[1], encoding='utf-8'))
styles = getSampleStyleSheet()
body = styles['BodyText']
body.fontSize, body.leading, body.alignment, body.spaceAfter = 13, 18, TA_JUSTIFY, 10

def decorate(canvas, doc):
    canvas.saveState()
    canvas.setFont('Helvetica', 8)
    canvas.drawString(72, A4[1] - 40, essay['title'].upper())
    canvas.drawCentredString(A4[0] / 2, 30, '- %d -' % doc.page)
    canvas.restoreState()

story = [Paragraph(essay['title'], styles['Title'])]
story += [Paragraph(re.sub(r'\{[-=]\}', '-<br/>', p), body) for p in essay['paragraphs']]
SimpleDocTemplate(sys.argv[2], pagesize=A4).build(story, onFirstPage=decorate, onLaterPages=decorate)

# A password-protected one-pager next to the main fixture.
from reportlab.pdfgen.canvas import Canvas
from reportlab.lib.pdfencrypt import StandardEncryption
c = Canvas(sys.argv[2].replace('reportlab.pdf', 'encrypted.pdf'), encrypt=StandardEncryption('secret', canPrint=0))
c.drawString(72, 720, 'Locked text')
c.save()

# Numbered section headings ("1. Introduction") set in a larger bold face.
from reportlab.platypus import Paragraph as P
body = essay['paragraphs'][0].replace('{-}', '').replace('{=}', '-')
SimpleDocTemplate(sys.argv[2].replace('reportlab.pdf', 'numbered.pdf'), pagesize=A4).build(
    [P(essay['title'], styles['Title']), P('1. Introduction', styles['Heading1']), P(body, styles['BodyText']),
     P('2. Methods', styles['Heading1']), P(body, styles['BodyText'])])
