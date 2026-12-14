// Файлы, которые бот отправляет по разовым поручениям (поле doc.file в kind 'ask'). Лежат в files/, вкладываются в воркер.
import sravnenie from '../files/Sravnenie_komanda_vs_est.pdf';
import cifrovye from '../files/EnerGo_Cifrovye_sistemy_dlya_marketologa.pdf';

export const FILES = { 'Sravnenie_komanda_vs_est.pdf': sravnenie, 'EnerGo_Cifrovye_sistemy_dlya_marketologa.pdf': cifrovye };
