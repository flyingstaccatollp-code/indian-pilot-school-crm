// CRM link for Google Forms.
// The app gives you this script with your own address and key already filled in:
// open the app, go to More, then "Connect your Google Forms", and tap "Copy the script".
// Paste it into a new project at script.google.com and run the function called start once.
var CRM_URL = 'https://YOUR-APP-ADDRESS/api/hook/form?key=YOUR-KEY';

function checkForms() {
  var props = PropertiesService.getScriptProperties();
  var files = DriveApp.searchFiles("mimeType = 'application/vnd.google-apps.spreadsheet' and title contains '(Responses)' and trashed = false");
  while (files.hasNext()) {
    var file = files.next(), id = file.getId();
    try {
      var sheet = SpreadsheetApp.openById(id).getSheets()[0];
      var last = sheet.getLastRow(), done = Number(props.getProperty(id) || 1);
      while (last > done) {
        var cols = sheet.getLastColumn(), to = Math.min(last, done + 20);
        var headers = sheet.getRange(1, 1, 1, cols).getDisplayValues()[0];
        var values = sheet.getRange(done + 1, 1, to - done, cols).getDisplayValues();
        var rows = values.map(function (v, i) { return { n: done + 1 + i, values: v }; });
        var res = UrlFetchApp.fetch(CRM_URL, { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
          payload: JSON.stringify({ form: file.getName().replace(/\s*\(Responses\)\s*$/i, ''), sheetId: id, headers: headers, rows: rows }) });
        if (res.getResponseCode() !== 200) break;
        done = to; props.setProperty(id, String(done));
      }
    } catch (err) { console.log(file.getName() + ': ' + err); }
  }
}

function start() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('checkForms').timeBased().everyMinutes(5).create();
  checkForms();
}
