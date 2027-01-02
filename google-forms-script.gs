// The app gives you this script with your own address and key filled in: More, Connect your Google Forms, Copy the script.
// CRM link for Google Forms. Reads every Google Form in this Google account every 5 minutes,
// including forms created later, and sends new responses and each form's share link to the CRM.
var CRM_URL = 'https://YOUR-APP-ADDRESS/api/hook/form?key=YOUR-KEY';

function answerText(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(answerText).filter(String).join(', ');
  return String(v);
}

function send(body) {
  return UrlFetchApp.fetch(CRM_URL, { method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify(body) });
}

function checkForms(first) {
  var props = PropertiesService.getScriptProperties();
  var skip = { PAGE_BREAK: 1, SECTION_HEADER: 1, IMAGE: 1, VIDEO: 1 };
  var list = [];
  var files = DriveApp.searchFiles("mimeType = 'application/vnd.google-apps.form' and trashed = false");
  while (files.hasNext()) {
    var file = files.next(), id = file.getId();
    try {
      var form = FormApp.openById(id), responses = form.getResponses();
      list.push({ id: id, name: file.getName(), title: form.getTitle(), url: form.getPublishedUrl(), editUrl: form.getEditUrl(), open: form.isAcceptingResponses(), responses: responses.length });
      var done = Number(props.getProperty(id) || 0);
      if (responses.length <= done) continue;
      var items = form.getItems().filter(function (it) { return !skip[String(it.getType())]; });
      var headers = ['Timestamp'].concat(items.map(function (it) { return it.getTitle(); })).concat(['Respondent email']);
      while (responses.length > done) {
        var to = Math.min(responses.length, done + 20), rows = [];
        for (var i = done; i < to; i++) {
          var r = responses[i], byId = {};
          r.getItemResponses().forEach(function (ir) { byId[ir.getItem().getId()] = answerText(ir.getResponse()); });
          var values = [Utilities.formatDate(r.getTimestamp(), 'Asia/Kolkata', 'dd/MM/yyyy HH:mm:ss')];
          items.forEach(function (it) { values.push(byId[it.getId()] || ''); });
          values.push(r.getRespondentEmail() || '');
          rows.push({ n: i + 2, values: values });
        }
        var res = send({ form: file.getName(), sheetId: id, headers: headers, rows: rows, quiet: first === 'first' });
        if (res.getResponseCode() !== 200) break;
        done = to; props.setProperty(id, String(done));
      }
    } catch (err) { console.log(file.getName() + ': ' + err); }
  }
  if (list.length) send({ forms: list });
}

function start() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkForms').timeBased().everyMinutes(5).create();
  checkForms('first'); // first run brings in all earlier responses without notifications
}
