/*
  =====================================================================
   MECANUM ROBOT - SINEK BEYNI (WEB SERIAL) KOPRUSU
  =====================================================================
   Donanim  : Arduino UNO + Adafruit Motor Shield V1 (AFMotor.h)
   Haberlesme: USB Seri Port, 115200 baud
   Komutlar :
     M,<vx>,<wz>\n  -> vx: ileri(+)/geri(-) [-255..255]
                       wz: sola(+)/saga(-)  [-255..255]
     S\n            -> Acil dur
   Guvenlik : 400 ms boyunca komut gelmezse motorlar otomatik durur.
  =====================================================================
*/

#include <AFMotor.h>

// 1) MOTOR - TEKER ESLESMESI
AF_DCMotor solArkaMotor(1);   // M1 -> sol arka
AF_DCMotor sagArkaMotor(2);   // M2 -> sag arka
AF_DCMotor sagOnMotor(3);     // M3 -> sag on
AF_DCMotor solOnMotor(4);     // M4 -> sol on

// 2) MOTOR YON DUZELTME (Ters donen teker varsa true yapin)
const bool TERS_SOL_ON   = false;
const bool TERS_SAG_ON   = false;
const bool TERS_SOL_ARKA = false;
const bool TERS_SAG_ARKA = false;

// 3) GUVENLIK VE HIZ AYARLARI
const unsigned long WATCHDOG_MS = 400; // Veri kesilirse 400 ms sonra dur
const int MIN_PWM = 70;                // Motorlarin donmeye basladigi alt esik

unsigned long sonKomutZamani = 0;
String tampon = "";

void motorSur(AF_DCMotor &motor, int hiz, bool ters) {
  hiz = constrain(hiz, -255, 255);
  if (abs(hiz) < MIN_PWM) hiz = 0;
  if (ters) hiz = -hiz;

  if (hiz > 0) {
    motor.setSpeed(hiz);
    motor.run(FORWARD);
  } else if (hiz < 0) {
    motor.setSpeed(-hiz);
    motor.run(BACKWARD);
  } else {
    motor.setSpeed(0);
    motor.run(RELEASE);
  }
}

void tekerler(int solOn, int sagOn, int solArka, int sagArka) {
  motorSur(solOnMotor,   solOn,   TERS_SOL_ON);
  motorSur(sagOnMotor,   sagOn,   TERS_SAG_ON);
  motorSur(solArkaMotor, solArka, TERS_SOL_ARKA);
  motorSur(sagArkaMotor, sagArka, TERS_SAG_ARKA);
}

void dur() {
  tekerler(0, 0, 0, 0);
}

void komutIsle(String satir) {
  satir.trim();
  if (satir.length() == 0) return;

  if (satir == "S") {
    dur();
    return;
  }

  if (satir.startsWith("M,")) {
    int v1 = satir.indexOf(',');
    int v2 = satir.indexOf(',', v1 + 1);
    if (v2 == -1) return;

    int vx = satir.substring(v1 + 1, v2).toInt(); // Ileri (+) / Geri (-)
    int wz = satir.substring(v2 + 1).toInt();     // Sola (+) / Saga (-)

    // Sola donuste (wz > 0) sol tekerler yavaslar/geri, sag tekerler hizlanir/ileri
    int sol = constrain(vx - wz, -255, 255);
    int sag = constrain(vx + wz, -255, 255);

    tekerler(sol, sag, sol, sag);
    sonKomutZamani = millis();
  }
}

void setup() {
  Serial.begin(115200);
  dur();
  Serial.println(F("FLY_ROBOT_READY"));
}

void loop() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\n') {
      komutIsle(tampon);
      tampon = "";
    } else if (c != '\r') {
      tampon += c;
    }
  }

  if (millis() - sonKomutZamani > WATCHDOG_MS) {
    dur();
  }
}
