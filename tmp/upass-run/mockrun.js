var m = require("./upass.js");

// Stub puppeteer-core.launch so upass.js's browser launch throws a controlled error
var puppeteer = require("puppeteer-core");
var origLaunch = puppeteer.launch;
puppeteer.launch = async function(options) {
  throw new Error("STUBBED: browser launch mocked for test");
};

// Feed classify inputs through the classifier
var tests = [
  {"code":"0","data":{"guid":"123","session":"abc"},"app_role_id":"r1"},       // valid
  {"code":"1086"},                                                              // 2fa
  {"code":"1005"},                                                              // invalid
  {"code":"1013"},                                                              // waf
  {"code":"999","message":"captcha required"}                                   // error via message
];

console.log("=== CLASSIFY INPUT SEQUENCE ===");
for(var i=0; i<tests.length; i++) {
  var r = m.classify(JSON.stringify(tests[i]));
  console.log("case", i, "=>", r.status);
}

// Now test saveResultFiles — first let's see what upass.js exports
console.log("\n=== EXPORTS CHECK ===");
console.log("createJar:", typeof m.createJar);
console.log("postJson:", typeof m.postJson);
console.log("solveWaf:", typeof m.solveWaf);
console.log("doLogin:", typeof m.doLogin);
console.log("LiveDashboard:", typeof m.LiveDashboard);

// Try calling saveResultFiles if it exists
if (typeof m.saveResultFiles === "function") {
  console.log("\n--- Calling saveResultFiles ---");
  try {
    m.saveResultFiles("test@example.com", "password1", "guid-abc", "sess-xyz", {synthetic:true});
    console.log("saveResultFiles: OK (files created)");
    // Check output
    var fs = require("fs");
    var outdir = "/tmp/upass-run/output";
    if (fs.existsSync(outdir)) {
      var files = fs.readdirSync(outdir);
      console.log("output dir files:", files);
      files.forEach(function(f) {
        var content = fs.readFileSync(outdir + "/" + f, "utf8");
        console.log(f + " => ", content.substring(0, 100));
      });
    }
  } catch(e) {
    console.log("saveResultFiles error:", e.message);
  }
} else {
  console.log("\nsaveResultFiles: NOT EXPORTED from upass.js");
  console.log("Available:", Object.keys(m).join(", "));
}

// Restore
puppeteer.launch = origLaunch;

console.log("\n=== MOCKRUN: COMPLETE ===");